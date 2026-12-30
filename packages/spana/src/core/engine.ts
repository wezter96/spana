import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Predicate } from "effect";
import { ifDefined, ifTruthy, optionalItems } from "./compact.js";
import type { WebPerfSnapshot } from "../diagnostics/web-perf.js";
import { runEffectPromise } from "../effect/runtime.js";
import type { RawDriverService, LaunchOptions } from "../drivers/raw-driver.js";
import { formatError } from "../errors.js";
import {
  FlowSkippedError,
  isFlowSkippedError,
  type FlowContext,
  type FlowDefinition,
} from "../api/flow.js";
import type { Platform } from "../schemas/selector.js";
import { createPromiseApp, resolveFlowUrl } from "../api/app.js";
import { createPromiseExpect } from "../api/expect.js";
import {
  createFlowAgent,
  withActiveReplayCache,
  type ActiveReplayCache,
  type AgentProviderConfig,
  type FlowAgent,
} from "../api/agent-fixture.js";
import { step as recordNamedStep, withActiveStepRecorder } from "../api/suite.js";
import { isInterruptibleFlow, registerNativeFlowRuntime } from "../api/native-runtime.js";
import { isPlainLaunch, mergeLaunchOptions } from "../drivers/launch-options.js";
import { prepareFlowClock } from "../drivers/virtual-clock.js";
import type { CoordinatorConfig } from "../smart/coordinator.js";
import type { Attachment, StepResult, ScenarioStepResult, FlowError } from "../report/types.js";
import type { ArtifactConfig, ProvConfig, StorybookConfig } from "../schemas/config.js";
import {
  captureArtifacts,
  flowArtifactDir,
  resolveArtifactConfig,
  safeArtifactName,
} from "./artifacts.js";
import { createStepRecorder } from "./step-recorder.js";
import { classifyError } from "../report/classify-error.js";
import { SessionManager, createSessions } from "./session-manager.js";
import { getFlowSkip } from "./runner.js";
import { isRecord } from "./type-guards.js";
import type { CoverageEntry, CoverageRange, executedSourceFiles } from "./impact-map.js";
import type { AttachedCassette, NetworkCassetteConfig } from "./network-cassette.js";
import type { Element } from "../schemas/element.js";
import { FlowTimer, type FlowTimings } from "./flow-timing.js";
import type { StepFrameEntry } from "./step-filmstrip.js";
import type {
  CdpScreencastLike,
  PlaybackStepMarker,
  VideoRecorderHandle,
} from "./video-recorder.js";

// Scripts and source maps fetched for --record-impact, shared by the flows of this process.
const impactScriptCache: Parameters<typeof executedSourceFiles>[1] = new Map();

/** How long a timed-out Effect-native flow body may take to run its finalizers. */
const INTERRUPT_GRACE_MS = 10_000;

function isCdpScreencastCapable(channel: unknown): channel is CdpScreencastLike {
  return (
    isRecord(channel) &&
    typeof channel["sendCommand"] === "function" &&
    typeof channel["onEvent"] === "function"
  );
}

interface ParsedCoverageFunction {
  ranges: CoverageRange[];
}

function toCoverageRange(raw: unknown): CoverageRange | undefined {
  if (!isRecord(raw)) return undefined;
  const startOffset = raw["startOffset"];
  const endOffset = raw["endOffset"];
  const count = raw["count"];
  if (
    typeof startOffset !== "number" ||
    !Number.isFinite(startOffset) ||
    typeof endOffset !== "number" ||
    !Number.isFinite(endOffset) ||
    typeof count !== "number" ||
    !Number.isFinite(count)
  ) {
    return undefined;
  }
  return { startOffset, endOffset, count };
}

function toCoverageFunction(raw: unknown): ParsedCoverageFunction | undefined {
  if (!isRecord(raw) || !Array.isArray(raw["ranges"])) return undefined;
  const ranges: CoverageRange[] = [];
  for (const item of raw["ranges"]) {
    const range = toCoverageRange(item);
    if (range) ranges.push(range);
  }
  return { ranges };
}

function toCoverageEntry(raw: unknown): CoverageEntry | undefined {
  if (!isRecord(raw) || typeof raw["url"] !== "string" || !Array.isArray(raw["functions"])) {
    return undefined;
  }
  const functions: ParsedCoverageFunction[] = [];
  for (const item of raw["functions"]) {
    const fn = toCoverageFunction(item);
    if (fn) functions.push(fn);
  }
  return { url: raw["url"], functions };
}

function toCoverageEntries(entries: unknown[]): CoverageEntry[] {
  const out: CoverageEntry[] = [];
  for (const raw of entries) {
    const entry = toCoverageEntry(raw);
    if (entry) out.push(entry);
  }
  return out;
}

function buildPlaybackStepMarkers(steps: StepResult[]): PlaybackStepMarker[] {
  let cursorMs = 0;
  return steps.map((step, index) => {
    const startedAtMs = step.startedAtMs ?? cursorMs;
    cursorMs = startedAtMs + Math.max(1, step.durationMs);
    const sel = isRecord(step.selector) ? step.selector : undefined;
    const pt = isRecord(sel?.["point"]) ? sel["point"] : undefined;
    const tapPoint =
      pt && typeof pt["x"] === "number" && typeof pt["y"] === "number"
        ? { x: pt["x"], y: pt["y"] }
        : undefined;
    return {
      index,
      command: step.command,
      selector: step.selector,
      startedAtMs,
      durationMs: step.durationMs,
      status: step.status,
      ...ifDefined(step.error, (defined) => ({ error: defined })),
      ...ifTruthy(tapPoint, (v) => ({ tapPoint: v })),
    };
  });
}

function skipRuntime(reason?: string): never;
function skipRuntime(condition: boolean, reason?: string): void;
function skipRuntime(reasonOrCondition?: string | boolean, maybeReason?: string): void {
  if (typeof reasonOrCondition === "boolean") {
    if (reasonOrCondition) {
      throw new FlowSkippedError(maybeReason);
    }
    return;
  }
  throw new FlowSkippedError(reasonOrCondition);
}

export interface TestResult {
  name: string;
  platform: Platform;
  /** Underlying driver/engine used for this flow (e.g. `"android-agent"`, `"uiautomator2"`, `"wda"`). */
  driverType?: string;
  status: "passed" | "failed" | "skipped";
  modifier?: "skip" | "fixme";
  skipReason?: string;
  flaky?: boolean;
  attempts?: number;
  durationMs: number;
  error?: FlowError;
  attachments?: Attachment[];
  steps?: StepResult[];
  scenarioSteps?: ScenarioStepResult[];
  tags?: string[];
  annotations?: Array<{ type: string; description?: string }>;
  /** Where the flow's time went: setup, body, artifacts, every app/expect call (1.33). */
  timings?: FlowTimings;
  /** Web-app performance snapshot captured when `--profile` / `profiling.enabled` is active. */
  webPerf?: WebPerfSnapshot;
  /** Every-step frame entries captured when `--filmstrip` / `artifacts.stepFrames.enabled` is active. */
  stepFrames?: StepFrameEntry[];
}

export interface EngineConfig {
  appId: string;
  platform: Platform;
  /** Underlying driver/engine label for reports (e.g. `"android-agent"`, `"uiautomator2"`, `"wda"`). */
  driverType?: string;
  coordinatorConfig: CoordinatorConfig;
  autoLaunch?: boolean | undefined;
  /** Skip the auto-launch when the app is already in the foreground (`apps.android.reuseRunningApp`). */
  reuseRunningApp?: boolean;
  /** Capture a WebPerfSnapshot at the end of web flows (`spana test --profile`). */
  profiling?: boolean;
  flowTimeout?: number;
  /** Default timeout for `expect(fn).toPass()` / `expect.poll()`. Defaults to remaining flow timeout. */
  toPassTimeout?: number | undefined;
  /** Zero-based unique worker index across all workers/processes. */
  workerIndex?: number;
  /** Zero-based slot index within active parallel workers (`0..workers-1`). */
  parallelIndex?: number;
  artifactConfig?: ArtifactConfig | undefined;
  launchOptions?: LaunchOptions | undefined;
  hooks?: ProvConfig["hooks"];
  debugOnFailure?: boolean | undefined;
  updateBaselines?: boolean | undefined;
  storybook?: StorybookConfig | undefined;
  visualRegression?: ProvConfig["visualRegression"];
  replayCache?: ProvConfig["replayCache"];
  strictCache?: boolean;
  /** Record / replay this flow's backend calls (web). See `execution.web.networkCassette`. */
  networkCassette?: NetworkCassetteConfig | undefined;
  agent?: AgentProviderConfig | undefined;
}

type EngineFlowContext = FlowContext & {
  updateBaselines: boolean;
  __scenarioSteps?: ScenarioStepResult[];
};

interface FlowRuntime {
  readonly flow: FlowDefinition;
  readonly driver: RawDriverService;
  readonly config: EngineConfig;
  readonly platform: Platform;
  readonly start: number;
  readonly timeout: number;
  readonly autoLaunch: boolean;
  readonly artifactConfig: ReturnType<typeof resolveArtifactConfig>;
  readonly stepRecorder: ReturnType<typeof createStepRecorder>;
  readonly mergedCoordinatorConfig: CoordinatorConfig;
  readonly effectiveAppId: string;
  readonly workerIndex: number;
  readonly parallelIndex: number;
  readonly isExpectedToFail: boolean;
  readonly softFailures: unknown[];
  readonly extraCleanups: Array<() => Promise<void>>;
  readonly app: ReturnType<typeof createPromiseApp>;
  readonly expect: ReturnType<typeof createPromiseExpect>;
  /** Replay settings the flow body runs under; `createFlowAgent()` calls inside it inherit them. */
  readonly replayCache: ActiveReplayCache;
  /** The flow's agent, or `undefined` when the flow never touched `ctx.agent`. */
  readonly createdAgent: () => FlowAgent | undefined;
  readonly flowTimer: FlowTimer;
  readonly flowAbort: AbortController;
  readonly flowCtx: EngineFlowContext;
  readonly sessionManager: SessionManager;
  readonly wantRecording: boolean;
  lastActiveDriver: RawDriverService;
  videoRecorder: VideoRecorderHandle | undefined;
  videoOffsetMs?: number;
  /** `defaults.virtualClock`: installs the clock in a page the flow took over live. */
  startClock?: (() => Promise<void>) | undefined;
  collectingCoverage: boolean;
  recordingFinalized: boolean;
}

interface ViewportDimensions {
  width: number;
  height: number;
}

interface RecordingStopResult {
  playbackJsonPath?: string;
  videoPath?: string;
  frameCount: number;
}

function mergeFlowCoordinatorConfig(
  coordinatorConfig: CoordinatorConfig,
  flowDefaults: FlowDefinition["config"]["defaults"],
  outputDir: string,
): CoordinatorConfig {
  const withOutputDir = { ...coordinatorConfig, outputDir };
  if (!flowDefaults) return withOutputDir;
  return {
    ...withOutputDir,
    defaults: {
      ...coordinatorConfig.defaults,
      timeout: flowDefaults.waitTimeout ?? coordinatorConfig.defaults?.timeout,
      pollInterval: flowDefaults.pollInterval ?? coordinatorConfig.defaults?.pollInterval,
      settleTimeout: flowDefaults.settleTimeout ?? coordinatorConfig.defaults?.settleTimeout,
      ...ifDefined(
        flowDefaults.initialPollInterval ?? coordinatorConfig.defaults?.initialPollInterval,
        (defined) => ({ initialPollInterval: defined }),
      ),
    },
    waitForIdleTimeout: flowDefaults.waitForIdleTimeout ?? coordinatorConfig.waitForIdleTimeout,
    typingDelay: flowDefaults.typingDelay ?? coordinatorConfig.typingDelay,
    hierarchyCacheTtl: flowDefaults.hierarchyCacheTtl ?? coordinatorConfig.hierarchyCacheTtl,
  };
}

function isFlowExpectedToFail(flow: FlowDefinition, platform: Platform): boolean {
  const cond = flow.config.fail;
  if (!cond) return false;
  if (cond === true) return true;
  if (typeof cond !== "object") return false;
  const platforms = [cond.platform ?? []].flat();
  const matchesPlatform = !platforms.length || platforms.includes(platform);
  const matchesEnv = !cond.env || Boolean(process.env[cond.env]);
  return matchesPlatform && matchesEnv;
}

function aggregateSoftFailures(softFailures: unknown[], hardFailure?: Error): AggregateError {
  const messages = softFailures.map(
    (error, i) => `${i + 1}. ${Predicate.isError(error) ? error.message : String(error)}`,
  );
  const prefix = hardFailure ? `${hardFailure.message}\n` : "";
  return new AggregateError(
    hardFailure ? [hardFailure, ...softFailures] : softFailures,
    `${prefix}${softFailures.length} soft assertion(s) failed:\n${messages.join("\n")}`,
    { cause: hardFailure ?? softFailures[0] },
  );
}

interface WorkerIndices {
  workerIndex: number;
  parallelIndex: number;
}

function resolveWorkerIndices(config: EngineConfig): WorkerIndices {
  const workerOffset = Number.parseInt(process.env.SPANA_WORKER_INDEX_OFFSET ?? "0", 10) || 0;
  const workerIndex = config.workerIndex ?? workerOffset;
  const parallelIndex = config.parallelIndex ?? workerIndex;
  return { workerIndex, parallelIndex };
}

function createFlowSessions(
  sessionManager: SessionManager,
  flowMeta: NonNullable<Parameters<typeof createSessions>[3]>,
) {
  let parseFn: ((raw: string) => Element) | undefined;
  return createSessions(
    sessionManager,
    async (opts) => {
      const [{ makePlaywrightDriver }, { parseWebHierarchy }] = await Promise.all([
        import("../drivers/playwright.js"),
        import("../drivers/playwright-parser.js"),
      ]);
      parseFn = parseWebHierarchy;
      return runEffectPromise(
        makePlaywrightDriver({
          browser: opts.browser,
          headless: opts.headless ?? true,
          baseUrl: opts.baseUrl,
          storageState: opts.storageState,
          verboseLogging: opts.verboseLogging,
        }),
      );
    },
    {
      parse: (raw: string) => {
        if (!parseFn) throw new Error("Secondary web session parser not initialized");
        return parseFn(raw);
      },
    },
    { ...flowMeta, platform: "web" },
  );
}

function resolveFlowSettings(flow: FlowDefinition, config: EngineConfig) {
  const artifactConfig = resolveArtifactConfig(config.artifactConfig, flow.config.artifacts);
  const launchOptions = mergeLaunchOptions(config.launchOptions, flow.config.launchOptions);
  const mergedCoordinatorConfig = mergeFlowCoordinatorConfig(
    config.coordinatorConfig,
    flow.config.defaults,
    artifactConfig.outputDir,
  );
  return {
    // A flow's own deepLink means it wants a launch even when the project turned autoLaunch off.
    autoLaunch:
      flow.config.autoLaunch ??
      (flow.config.launchOptions?.deepLink ? true : config.autoLaunch) ??
      true,
    timeout: flow.config.timeout ?? config.flowTimeout ?? 60_000,
    artifactConfig,
    launchOptions,
    mergedCoordinatorConfig,
    effectiveAppId: flow.config.baseUrl ?? config.appId,
  };
}

function setupFlowSession(
  flow: FlowDefinition,
  driver: RawDriverService,
  config: EngineConfig,
  start: number,
): FlowRuntime {
  const { platform } = config;
  const settings = resolveFlowSettings(flow, config);
  const {
    autoLaunch,
    timeout,
    artifactConfig,
    launchOptions,
    mergedCoordinatorConfig,
    effectiveAppId,
  } = settings;
  const stepRecorder = createStepRecorder(
    driver,
    artifactConfig,
    flow.name,
    platform,
    artifactConfig.playback || artifactConfig.video !== "off" ? start : undefined,
  );

  const softFailures: unknown[] = [];
  const extraCleanups: Array<() => Promise<void>> = [];
  const { workerIndex, parallelIndex } = resolveWorkerIndices(config);
  const isExpectedToFail = isFlowExpectedToFail(flow, platform);

  const recordSoftFailure: NonNullable<
    NonNullable<
      NonNullable<Parameters<typeof createPromiseApp>[4]>["flowContext"]
    >["recordSoftFailure"]
  > = (error) => {
    softFailures.push(error);
  };

  const flowMeta = {
    flowFilePath: flow.sourcePath ?? "",
    flowName: flow.name,
    platform,
    updateBaselines: config.updateBaselines ?? false,
    flowDeadlineMs: start + timeout,
    toPassTimeout: config.toPassTimeout,
    recordSoftFailure,
  };

  let lastActiveDriver: RawDriverService = driver;
  const setActiveDriver = (active: RawDriverService) => {
    lastActiveDriver = active;
  };

  const app = createPromiseApp(driver, effectiveAppId, mergedCoordinatorConfig, stepRecorder, {
    platform,
    ...ifDefined(config.storybook, (defined) => ({ storybook: defined })),
    ...ifDefined(launchOptions, (launch) => ({ launchOptions: launch })),
    ...ifDefined(flow.config.baseUrl, (flowBaseUrl) => ({ flowBaseUrl })),
    onRegisterCleanup: (fn) => extraCleanups.push(fn),
    onActiveDriver: setActiveDriver,
    flowContext: flowMeta,
    ...ifDefined(config.visualRegression, (visualRegression) => ({ visualRegression })),
  });
  const expect = createPromiseExpect(
    driver,
    mergedCoordinatorConfig,
    stepRecorder,
    flowMeta,
    config.visualRegression,
  );
  const flowAbort = new AbortController();
  const replayCache: ActiveReplayCache = {
    signal: flowAbort.signal,
    ...ifDefined(config.strictCache ? "strict" : config.replayCache?.mode, (value) => ({
      mode: value,
    })),
    ...ifDefined(config.replayCache?.dir, (value) => ({ dir: value })),
    ...ifDefined(config.agent, (value) => ({ provider: value })),
  };
  // Built on first `ctx.agent` access, so flows without agent steps pay nothing.
  let agent: FlowAgent | undefined;
  const getAgent = (): FlowAgent =>
    (agent ??= createFlowAgent({
      flowName: flow.name,
      platform,
      app,
      signal: flowAbort.signal,
      cacheDir: replayCache.dir,
      cacheMode: replayCache.mode,
      provider: replayCache.provider,
    }));

  const flowTimer = new FlowTimer({
    ...ifDefined(flow.sourcePath, (defined) => ({ sourcePath: defined })),
  });
  const sessionManager = new SessionManager();
  const sessions = createFlowSessions(sessionManager, flowMeta);

  // Mutable context so compiled Gherkin flows can attach scenarioSteps via __scenarioSteps
  const flowCtx: EngineFlowContext = {
    app: flowTimer.instrument(app, "app"),
    expect: flowTimer.instrument(expect, "expect"),
    platform,
    sessions,
    workerIndex,
    parallelIndex,
    get agent() {
      return getAgent();
    },
    step: recordNamedStep,
    skip: skipRuntime,
    updateBaselines: flowMeta.updateBaselines,
    signal: flowAbort.signal,
  };
  registerNativeFlowRuntime(flowCtx, {
    driver,
    appId: effectiveAppId,
    platform,
    coordinatorConfig: mergedCoordinatorConfig,
    recorder: stepRecorder,
    ...ifDefined(flow.config.baseUrl, (value) => ({ flowBaseUrl: value })),
    onActiveDriver: setActiveDriver,
  });

  const runtime: FlowRuntime = {
    flow,
    driver,
    config,
    platform,
    start,
    timeout,
    autoLaunch,
    artifactConfig,
    stepRecorder,
    mergedCoordinatorConfig,
    effectiveAppId,
    workerIndex,
    parallelIndex,
    isExpectedToFail,
    softFailures,
    extraCleanups,
    app,
    expect,
    replayCache,
    createdAgent: () => agent,
    flowTimer,
    flowAbort,
    flowCtx,
    sessionManager,
    wantRecording: artifactConfig.video !== "off" || artifactConfig.playback,
    get lastActiveDriver() {
      return lastActiveDriver;
    },
    set lastActiveDriver(active: RawDriverService) {
      lastActiveDriver = active;
    },
    videoRecorder: undefined,
    collectingCoverage: false,
    recordingFinalized: false,
  };
  return runtime;
}

function getArtifactDriver(rt: FlowRuntime): RawDriverService {
  return rt.lastActiveDriver.domChannel?.isConnected() === false ? rt.driver : rt.lastActiveDriver;
}

function buildBaseFlowFields(
  rt: FlowRuntime,
  steps: StepResult[],
  durationMs: number,
): Pick<
  TestResult,
  "name" | "platform" | "durationMs" | "steps" | "scenarioSteps" | "tags" | "annotations"
> {
  return {
    name: rt.flow.name,
    platform: rt.platform,
    durationMs,
    steps,
    ...ifDefined(rt.flowCtx["__scenarioSteps"], (value) => ({ scenarioSteps: value })),
    ...ifTruthy(rt.flow.config.tags, (val) => ({ tags: val })),
    ...ifTruthy(rt.flow.config.annotations, (val) => ({ annotations: val })),
  };
}

async function captureImpactSources(
  entries: unknown[],
  dir: string,
  rt: FlowRuntime,
  attachments: Attachment[],
): Promise<void> {
  if (!rt.artifactConfig.recordImpact) return;
  const appOrigin = /^https?:\/\//.test(rt.effectiveAppId)
    ? new URL(rt.effectiveAppId).origin
    : undefined;
  const { executedSourceFiles } = await import("./impact-map.js");
  const files = await executedSourceFiles(toCoverageEntries(entries), impactScriptCache, {
    ...ifTruthy(appOrigin, (val) => ({ appOrigins: [val] })),
    ...ifDefined(rt.artifactConfig.impactIgnoreScripts, (defined) => ({ ignoreScripts: defined })),
  });
  const impactPath = join(dir, "impact-sources.json");
  writeFileSync(impactPath, JSON.stringify({ files }), "utf8");
  attachments.push({
    name: "impact-sources",
    contentType: "application/json",
    path: impactPath,
  });
}

async function captureFlowCoverage(
  rt: FlowRuntime,
  attachments: Attachment[],
  status: "passed" | "failed",
): Promise<void> {
  if (!rt.collectingCoverage || !rt.driver.stopJSCoverage) return;
  rt.collectingCoverage = false;
  try {
    const entries = await runEffectPromise(rt.driver.stopJSCoverage());
    const dir = flowArtifactDir(rt.artifactConfig, rt.flow.name, rt.platform);
    const path = join(dir, "js-coverage.json");
    writeFileSync(path, JSON.stringify(entries), "utf8");
    attachments.push({ name: "js-coverage", contentType: "application/json", path });
    await captureImpactSources(entries, dir, rt, attachments);
  } catch (error) {
    if (status === "passed") throw error;
    console.warn(
      `Failed to capture JavaScript coverage: ${Predicate.isError(error) ? error.message : String(error)}`,
    );
  }
}

async function readDriverViewport(
  driver: RawDriverService,
): Promise<ViewportDimensions | undefined> {
  let viewport: ViewportDimensions | undefined;
  try {
    const info = await runEffectPromise(Effect.orDie(driver.getDeviceInfo));
    if (info.screenWidth > 0 && info.screenHeight > 0) {
      viewport = { width: info.screenWidth, height: info.screenHeight };
    }
  } catch (err) {
    if (process.env["SPANA_DEBUG"]) {
      process.stderr.write(`[spana] Failed to read driver viewport: ${String(err)}\n`);
    }
  }
  return viewport;
}

async function stopVideoRecorderBestEffort(
  videoRecorder: VideoRecorderHandle | undefined,
  options: {
    keep: boolean;
    outputDir: string;
    fileStem: string;
    steps: StepResult[];
    viewport: ViewportDimensions | undefined;
  },
): Promise<RecordingStopResult | undefined> {
  if (!videoRecorder) return undefined;
  let result: RecordingStopResult | undefined;
  try {
    result = await videoRecorder.stop({
      keep: options.keep,
      outputDir: options.outputDir,
      fileStem: options.fileStem,
      steps: buildPlaybackStepMarkers(options.steps),
      viewport: options.viewport,
    });
  } catch (err) {
    if (process.env["SPANA_DEBUG"]) {
      process.stderr.write(`[spana] Failed to stop video recorder: ${String(err)}\n`);
    }
  }
  return result;
}

async function appendRecordingAttachments(
  rt: FlowRuntime,
  stopRes: RecordingStopResult | undefined,
  outputDir: string,
  fileStem: string,
  steps: StepResult[],
  durationMs: number,
  viewport: ViewportDimensions | undefined,
  attachments: Attachment[],
): Promise<void> {
  if (stopRes?.videoPath) {
    attachments.push({
      name: "video",
      contentType: stopRes.videoPath.endsWith(".webm") ? "video/webm" : "video/mp4",
      path: stopRes.videoPath,
    });
  }

  if (stopRes?.playbackJsonPath) {
    attachments.push({
      name: "playback",
      contentType: "application/json",
      path: stopRes.playbackJsonPath,
    });
    return;
  }

  const { buildPlaybackTraceFromSteps } = await import("./video-recorder.js");
  const fallbackTrace = buildPlaybackTraceFromSteps({
    flowName: rt.flow.name,
    platform: rt.platform,
    durationMs,
    steps,
    ...ifDefined(viewport, (value) => ({ viewport: value })),
    ...ifDefined(stopRes?.videoPath, (value) => ({ videoPath: value })),
    flowStart: rt.start,
    ...ifDefined(rt.videoOffsetMs, (value) => ({ videoOffsetMs: value })),
  });
  if (fallbackTrace) {
    const playbackPath = join(outputDir, `${fileStem}-playback.json`);
    writeFileSync(playbackPath, JSON.stringify(fallbackTrace), "utf8");
    attachments.push({
      name: "playback",
      contentType: "application/json",
      path: playbackPath,
    });
  }
}

async function finalizeFlowRecording(
  rt: FlowRuntime,
  status: "passed" | "failed",
  attachments: Attachment[],
  steps: StepResult[],
  durationMs: number,
): Promise<void> {
  if (rt.recordingFinalized || !rt.wantRecording) return;
  rt.recordingFinalized = true;

  const keep =
    rt.artifactConfig.video === "on" ||
    rt.artifactConfig.playback ||
    (rt.artifactConfig.video === "retain-on-failure" && status === "failed");

  const fileStem = safeArtifactName(rt.flow.name);
  const outputDir = keep
    ? flowArtifactDir(rt.artifactConfig, rt.flow.name, rt.platform)
    : rt.artifactConfig.outputDir;

  const viewport = await readDriverViewport(rt.driver);
  const stopRes = await stopVideoRecorderBestEffort(rt.videoRecorder, {
    keep,
    outputDir,
    fileStem,
    steps,
    viewport,
  });

  if (!keep) return;
  await appendRecordingAttachments(
    rt,
    stopRes,
    outputDir,
    fileStem,
    steps,
    durationMs,
    viewport,
    attachments,
  );
}

async function captureFlowDiagnostics(
  rt: FlowRuntime,
  status: "passed" | "failed",
  attachments: Attachment[],
  steps: StepResult[],
  durationMs: number,
  error?: { message: string; stack?: string },
): Promise<void> {
  if (!rt.artifactConfig.trace) return;
  try {
    const outDir = flowArtifactDir(rt.artifactConfig, rt.flow.name, rt.platform);
    const [consoleLogs, jsErrors, har, domSnapshot] = await Promise.all([
      rt.driver.getConsoleLogs
        ? runEffectPromise(Effect.orDie(rt.driver.getConsoleLogs())).catch(() => [])
        : Promise.resolve([]),
      rt.driver.getJSErrors
        ? runEffectPromise(Effect.orDie(rt.driver.getJSErrors())).catch(() => [])
        : Promise.resolve([]),
      rt.driver.getHAR
        ? runEffectPromise(Effect.orDie(rt.driver.getHAR())).catch(() => undefined)
        : Promise.resolve(undefined),
      runEffectPromise(Effect.orDie(rt.driver.dumpHierarchy)).catch(() => undefined),
    ]);
    const { buildRichFlowTrace, writeRichTraceBundle } = await import("./trace-viewer.js");
    const richTrace = buildRichFlowTrace({
      flowName: rt.flow.name,
      platform: rt.platform,
      status,
      durationMs,
      steps,
      consoleLogs,
      jsErrors,
      har,
      domSnapshot,
      domSnapshots: rt.stepRecorder.getDomSnapshots?.(),
      error,
    });
    const { traceJsonPath, traceViewerHtmlPath } = writeRichTraceBundle(richTrace, outDir);
    attachments.push(
      { name: "trace-json", contentType: "application/json", path: traceJsonPath },
      { name: "trace-viewer", contentType: "text/html", path: traceViewerHtmlPath },
    );
  } catch {
    // Trace viewer generation is best-effort
  }
}

async function buildEarlyFailureResult(rt: FlowRuntime, error: Error): Promise<TestResult> {
  const attachments = await captureArtifacts(
    rt.driver,
    rt.artifactConfig,
    rt.flow.name,
    rt.platform,
    "failed",
  );
  await captureFlowCoverage(rt, attachments, "failed");
  const steps = rt.stepRecorder.getSteps();
  const durationMs = Date.now() - rt.start;
  await finalizeFlowRecording(rt, "failed", attachments, steps, durationMs);
  return {
    ...buildBaseFlowFields(rt, steps, durationMs),
    status: "failed",
    error: classifyError(error, {
      ...ifDefined(rt.flow.sourcePath, (defined) => ({ flowFilePath: defined })),
      ...ifDefined(rt.stepRecorder.getLastFailureStack?.(), (defined) => ({
        fallbackStack: defined,
      })),
    }),
    attachments,
  };
}

async function buildRuntimeSkipResult(
  rt: FlowRuntime,
  error: FlowSkippedError,
): Promise<TestResult> {
  const steps = rt.stepRecorder.getSteps();
  const durationMs = Date.now() - rt.start;
  await finalizeFlowRecording(rt, "passed", [], steps, durationMs);
  return {
    ...buildBaseFlowFields(rt, steps, durationMs),
    status: "skipped",
    modifier: "skip",
    ...ifTruthy(error.reason, (v) => ({ skipReason: v })),
  };
}

function hasViewportOverride(flowConfig: FlowDefinition["config"]): boolean {
  return Boolean(
    flowConfig.viewport ||
    flowConfig.deviceScaleFactor !== undefined ||
    flowConfig.isMobile !== undefined ||
    flowConfig.hasTouch !== undefined,
  );
}

function resolveViewportDimensions(
  vp: FlowDefinition["config"]["viewport"],
  coordinatorConfig: CoordinatorConfig,
): ViewportDimensions {
  return {
    width: vp?.width ?? coordinatorConfig.screenWidth ?? 1280,
    height: vp?.height ?? coordinatorConfig.screenHeight ?? 720,
  };
}

function buildViewportOverrideOp(rt: FlowRuntime): Promise<void> | undefined {
  if (!hasViewportOverride(rt.flow.config) || !rt.driver.setViewport) return undefined;
  const vp = rt.flow.config.viewport;
  const { width, height } = resolveViewportDimensions(vp, rt.mergedCoordinatorConfig);
  const mobile = vp?.mobile ?? vp?.isMobile ?? rt.flow.config.isMobile;
  const isMobile = vp?.isMobile ?? vp?.mobile ?? rt.flow.config.isMobile;
  return runEffectPromise(
    rt.driver.setViewport({
      width,
      height,
      ...ifDefined(vp?.deviceScaleFactor ?? rt.flow.config.deviceScaleFactor, (value) => ({
        deviceScaleFactor: value,
      })),
      ...ifDefined(mobile, (value) => ({ mobile: value })),
      ...ifDefined(isMobile, (value) => ({ isMobile: value })),
      ...ifDefined(vp?.hasTouch ?? rt.flow.config.hasTouch, (value) => ({ hasTouch: value })),
    }),
  );
}

async function applyFlowOverrides(rt: FlowRuntime): Promise<void> {
  const overrideOps: Array<Promise<void>> = [];
  const viewportOp = buildViewportOverrideOp(rt);
  if (viewportOp) overrideOps.push(viewportOp);

  if ((rt.flow.config.locale || rt.flow.config.userAgent) && rt.driver.setEmulation) {
    overrideOps.push(
      runEffectPromise(
        rt.driver.setEmulation({
          ...ifTruthy(rt.flow.config.locale, (v) => ({ locale: v })),
          ...ifTruthy(rt.flow.config.userAgent, (v) => ({ userAgent: v })),
        }),
      ),
    );
  }
  if (overrideOps.length > 0) {
    await Promise.all(overrideOps);
  }
}

async function startFlowCoverage(rt: FlowRuntime): Promise<void> {
  if (!rt.artifactConfig.jsCoverage || rt.platform !== "web") return;
  if (!rt.driver.startJSCoverage || !rt.driver.stopJSCoverage) {
    throw new Error(
      "JavaScript coverage is not supported on web with the current driver; use Chromium with Playwright or direct CDP",
    );
  }
  await runEffectPromise(rt.driver.startJSCoverage());
  rt.collectingCoverage = true;
}

async function startFlowRecording(rt: FlowRuntime): Promise<void> {
  if (!rt.wantRecording) return;
  try {
    const {
      startAndroidVideoRecorder,
      startCdpScreencastRecorder,
      startIosSimulatorVideoRecorder,
    } = await import("./video-recorder.js");
    if (isCdpScreencastCapable(rt.driver.domChannel)) {
      rt.videoRecorder = await startCdpScreencastRecorder(rt.driver.domChannel, {
        flowName: rt.flow.name,
        platform: rt.platform,
        flowStart: rt.start,
        exportMp4: rt.artifactConfig.video !== "off",
      });
      return;
    }
    if (rt.artifactConfig.video === "off" || (rt.platform !== "android" && rt.platform !== "ios")) {
      return;
    }
    const info = await runEffectPromise(Effect.orDie(rt.driver.getDeviceInfo)).catch(
      () => undefined,
    );
    if (!info?.deviceId) return;
    const outDir = flowArtifactDir(rt.artifactConfig, rt.flow.name, rt.platform);
    const videoOut = join(outDir, `${safeArtifactName(rt.flow.name)}.mp4`);
    rt.videoOffsetMs = Date.now() - rt.start;
    rt.videoRecorder =
      rt.platform === "android"
        ? startAndroidVideoRecorder(info.deviceId, { outputPath: videoOut })
        : startIosSimulatorVideoRecorder(info.deviceId, { outputPath: videoOut });
  } catch {
    // Recording startup is best-effort — never block test execution
  }
}

async function prepareFlowExecution(rt: FlowRuntime): Promise<TestResult | undefined> {
  try {
    if (rt.driver.beginFlow) {
      await runEffectPromise(rt.driver.beginFlow(rt.flow.name));
    }
    await applyFlowOverrides(rt);
    rt.startClock = await prepareFlowClock(
      rt.driver,
      rt.mergedCoordinatorConfig.virtualClock,
      rt.platform,
    );
    await startFlowCoverage(rt);
  } catch (error) {
    return buildEarlyFailureResult(rt, Predicate.isError(error) ? error : new Error(String(error)));
  }
  await startFlowRecording(rt);
  rt.flowTimer.add("setupMs", Date.now() - rt.start);
  return undefined;
}

async function runBeforeEachHook(rt: FlowRuntime): Promise<TestResult | undefined> {
  const beforeEach = rt.config.hooks?.beforeEach;
  if (!beforeEach) return undefined;
  const hookStarted = performance.now();
  try {
    await rt.flowTimer.userCode(() =>
      beforeEach({
        app: rt.app,
        expect: rt.expect,
        platform: rt.platform,
        workerIndex: rt.workerIndex,
        parallelIndex: rt.parallelIndex,
        skip: skipRuntime,
      }),
    );
    return undefined;
  } catch (error) {
    if (isFlowSkippedError(error)) {
      return buildRuntimeSkipResult(rt, error);
    }
    return buildEarlyFailureResult(rt, Predicate.isError(error) ? error : new Error(String(error)));
  } finally {
    rt.flowTimer.add("hooksMs", performance.now() - hookStarted);
  }
}

async function runAfterEachHook(rt: FlowRuntime, result: TestResult): Promise<void> {
  const afterEach = rt.config.hooks?.afterEach;
  if (!afterEach) return;
  try {
    await afterEach({
      app: rt.app,
      expect: rt.expect,
      platform: rt.platform,
      workerIndex: rt.workerIndex,
      parallelIndex: rt.parallelIndex,
      result,
    });
  } catch (hookError) {
    console.warn(`afterEach hook failed: ${formatError(hookError)}`);
  }
}

async function runFlowBodyWithTimeout(rt: FlowRuntime): Promise<void> {
  let flowTimeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    await rt.flowTimer.phase("bodyMs", () => {
      let timedOut: Error | undefined;
      const body = withActiveStepRecorder(rt.stepRecorder, () =>
        withActiveReplayCache(rt.replayCache, () =>
          rt.flowTimer.userCode(() => rt.flow.fn(rt.flowCtx)),
        ),
      );
      const guardedBody = (async () => {
        try {
          const value = await body;
          if (timedOut) throw timedOut;
          return value;
        } catch (error) {
          throw timedOut ?? error;
        }
      })();
      return Promise.race([
        guardedBody,
        new Promise<never>((_, reject) => {
          flowTimeoutHandle = setTimeout(() => {
            const error = new Error(`Flow "${rt.flow.name}" timed out after ${rt.timeout}ms`);
            timedOut = error;
            rt.flowAbort.abort(error);
            if (!isInterruptibleFlow(rt.flow.fn)) {
              reject(error);
              return;
            }
            const grace = setTimeout(() => reject(error), INTERRUPT_GRACE_MS);
            void body.then(
              () => clearTimeout(grace),
              () => clearTimeout(grace),
            );
          }, rt.timeout);
        }),
      ]);
    });
  } finally {
    if (flowTimeoutHandle !== undefined) {
      clearTimeout(flowTimeoutHandle);
    }
  }
}

async function finalizePassedFlowResult(
  rt: FlowRuntime,
  cassette: AttachedCassette | undefined,
): Promise<TestResult> {
  rt.createdAgent()?.finalize(true);
  if (cassette?.stats.missed.length) {
    throw new Error(
      `networkCassette replay has no recording for ${cassette.stats.missed.length} call(s), e.g. ${cassette.stats.missed[0]}. Record again with mode "record" or "auto".`,
    );
  }
  cassette?.save();
  await cassette?.detach();

  const artifactsStarted = performance.now();
  const attachments = await captureArtifacts(
    rt.driver,
    rt.artifactConfig,
    rt.flow.name,
    rt.platform,
    "passed",
  );
  await captureFlowCoverage(rt, attachments, "passed");
  const steps = rt.stepRecorder.getSteps();
  const durationMs = Date.now() - rt.start;
  await finalizeFlowRecording(rt, "passed", attachments, steps, durationMs);
  await captureFlowDiagnostics(rt, "passed", attachments, steps, durationMs);
  const stepFrames = rt.stepRecorder.flushStepFrames ? await rt.stepRecorder.flushStepFrames() : [];
  rt.flowTimer.add("artifactsMs", performance.now() - artifactsStarted);

  return {
    ...buildBaseFlowFields(rt, steps, durationMs),
    status: "passed",
    attachments,
    ...(stepFrames.length > 0 ? { stepFrames } : {}),
  };
}

async function handleCassetteOnFailure(
  cassette: AttachedCassette | undefined,
  error: Error,
): Promise<void> {
  if (!cassette) return;
  if (cassette.stats.missed.length > 0) {
    error.message += `\n(networkCassette replay had no recording for ${cassette.stats.missed.length} call(s), e.g. ${cassette.stats.missed[0]})`;
  }
  await cassette.detach();
}

function finalizeExpectedFailureResult(rt: FlowRuntime, error: Error): TestResult {
  rt.createdAgent()?.finalize(true);
  const steps = rt.stepRecorder.getSteps();
  const durationMs = Date.now() - rt.start;
  return {
    ...buildBaseFlowFields(rt, steps, durationMs),
    status: "passed",
    annotations: [
      ...optionalItems(rt.flow.config.annotations),
      {
        type: "fail",
        description: error.message,
      },
    ],
  };
}

async function writeFailureBundleBestEffort(
  rt: FlowRuntime,
  flowError: FlowError,
  attachments: Attachment[],
): Promise<void> {
  if (!rt.artifactConfig.captureOnFailure) return;
  try {
    const safeName =
      rt.flow.name
        .replaceAll(/[^a-zA-Z0-9-_]/g, "_")
        .replaceAll(/_+/g, "_")
        .slice(0, 80) || "artifact";
    const artDir = join(
      rt.artifactConfig.outputDir,
      `${safeName}-${safeArtifactName(rt.platform)}`,
    );
    mkdirSync(artDir, { recursive: true });
    const { createFailureBundle, writeFailureBundle } = await import("../report/failure-bundle.js");
    const bundle = createFailureBundle(
      rt.flow.name,
      rt.platform,
      rt.stepRecorder.getSteps(),
      flowError,
      artDir,
      attachments,
      rt.flow.sourcePath,
    );
    writeFailureBundle(bundle, artDir);
  } catch {
    // Bundle writing is best-effort — don't block test execution
  }
}

async function finalizeFailedFlowResult(
  rt: FlowRuntime,
  error: Error,
  softFailureError: Error | undefined,
): Promise<TestResult> {
  rt.createdAgent()?.finalize(false, error);
  const failArtifactsStarted = performance.now();
  const artifactDriver = getArtifactDriver(rt);
  const attachments = await captureArtifacts(
    artifactDriver,
    rt.artifactConfig,
    rt.flow.name,
    rt.platform,
    "failed",
  );
  await captureFlowCoverage(rt, attachments, "failed");
  const steps = rt.stepRecorder.getSteps();
  const durationMs = Date.now() - rt.start;
  await finalizeFlowRecording(rt, "failed", attachments, steps, durationMs);

  const flowError =
    rt.softFailures.length > 0 && error !== softFailureError
      ? aggregateSoftFailures(rt.softFailures, error)
      : error;
  await captureFlowDiagnostics(rt, "failed", attachments, steps, durationMs, {
    message: flowError.message,
    ...ifDefined(flowError.stack, (defined) => ({ stack: defined })),
  });
  const stepFrames = rt.stepRecorder.flushStepFrames ? await rt.stepRecorder.flushStepFrames() : [];
  rt.flowTimer.add("artifactsMs", performance.now() - failArtifactsStarted);

  const classifiedError = classifyError(flowError, {
    ...ifDefined(rt.flow.sourcePath, (defined) => ({ flowFilePath: defined })),
    ...ifDefined(rt.stepRecorder.getLastFailureStack?.(), (defined) => ({
      fallbackStack: defined,
    })),
  });
  const result: TestResult = {
    ...buildBaseFlowFields(rt, steps, durationMs),
    status: "failed",
    error: classifiedError,
    attachments,
    ...(stepFrames.length > 0 ? { stepFrames } : {}),
  };

  await writeFailureBundleBestEffort(rt, classifiedError, attachments);

  if (rt.config.debugOnFailure) {
    const { runDebugReplOnce } = await import("./debug-repl.js");
    await runDebugReplOnce({
      app: rt.app,
      expect: rt.expect,
      driver: rt.driver,
      error: flowError,
      flowName: rt.flow.name,
      platform: rt.platform,
      parseHierarchy: rt.config.coordinatorConfig.parse,
    });
  }

  return result;
}

async function handleFlowBodyError(
  rt: FlowRuntime,
  error: Error,
  softFailureError: Error | undefined,
): Promise<TestResult> {
  if (isFlowSkippedError(error)) {
    return buildRuntimeSkipResult(rt, error);
  }
  const isUnexpectedPass =
    rt.isExpectedToFail && error.message.includes("was marked as expected to fail (flow.fail)");
  if (rt.isExpectedToFail && !isUnexpectedPass) {
    return finalizeExpectedFailureResult(rt, error);
  }
  return finalizeFailedFlowResult(rt, error, softFailureError);
}

async function cleanupFlowResources(rt: FlowRuntime): Promise<void> {
  await rt.extraCleanups
    .toReversed()
    .reduce<Promise<void>>(
      (chain, cleanup) => chain.then(() => cleanup().catch(() => {})),
      Promise.resolve(),
    );
  try {
    await rt.sessionManager.disconnectAll();
  } catch {
    // Best-effort cleanup — don't mask the primary result
  }
}

async function captureWebPerfSnapshot(rt: FlowRuntime, result: TestResult): Promise<void> {
  if (!rt.config.profiling || rt.platform !== "web") return;
  try {
    const { WEB_PERF_SNAPSHOT_EXPR } = await import("../diagnostics/web-perf.js");
    const snap = await rt.app
      .evaluate<WebPerfSnapshot | null>(WEB_PERF_SNAPSHOT_EXPR)
      .catch(() => null);
    if (snap && snap.url && snap.url !== "about:blank") {
      result.webPerf = {
        ...snap,
        flowName: rt.flow.name,
        ...ifTruthy(rt.flow.sourcePath, (v) => ({ flowFile: v })),
      };
    }
  } catch {
    // Best-effort: profiling must never break a passing flow.
  }
}

/** Web/Electron: a flow's own `url`, resolved against its base URL; undefined elsewhere. */
function flowStartUrl(rt: FlowRuntime): string | undefined {
  const { url } = rt.flow.config;
  if (!url || (rt.platform !== "web" && rt.platform !== "electron")) return undefined;
  return resolveFlowUrl(
    url,
    /^https?:\/\//.test(rt.effectiveAppId) ? rt.effectiveAppId : undefined,
  );
}

/**
 * `reuseRunningApp`: the auto-launch has nothing to apply and the app is already in front, so
 * relaunching would only cost a force-stop and a cold start. Only the auto-launch is skipped; an
 * explicit `app.launch()` in the flow body still relaunches.
 */
async function canReuseRunningApp(rt: FlowRuntime): Promise<boolean> {
  const { getAppState } = rt.driver;
  if (!rt.config.reuseRunningApp || !getAppState) return false;
  const launchOptions = mergeLaunchOptions(rt.config.launchOptions, rt.flow.config.launchOptions);
  if (!isPlainLaunch(launchOptions)) return false;
  const state = await runEffectPromise(
    getAppState(rt.effectiveAppId).pipe(Effect.orElseSucceed(() => "unknown" as const)),
  );
  return state === "foreground";
}

async function launchFlowApp(rt: FlowRuntime): Promise<void> {
  const startUrl = flowStartUrl(rt);
  // One navigation straight to the flow's start page instead of `/` and then openLink.
  if (startUrl !== undefined) {
    await rt.flowTimer.phase("bodyMs", () => rt.flowCtx.app.launch({ deepLink: startUrl }));
  } else if (rt.autoLaunch) {
    await rt.flowTimer.phase("bodyMs", async () => {
      if (!(await canReuseRunningApp(rt))) await rt.flowCtx.app.launch();
    });
  }
  await rt.startClock?.();
}

async function executeFlowBody(rt: FlowRuntime): Promise<TestResult> {
  let cassette: AttachedCassette | undefined;
  let softFailureError: Error | undefined;
  try {
    if (rt.config.networkCassette && rt.platform === "web") {
      const { attachNetworkCassette } = await import("./network-cassette.js");
      cassette = await attachNetworkCassette(
        rt.app,
        rt.config.networkCassette,
        `${rt.flow.sourcePath ?? ""}::${rt.flow.name}`,
      );
    }
    await launchFlowApp(rt);
    await runFlowBodyWithTimeout(rt);

    if (rt.softFailures.length > 0) {
      softFailureError = aggregateSoftFailures(rt.softFailures);
      throw softFailureError;
    }
    if (rt.isExpectedToFail) {
      throw new Error(
        `Flow "${rt.flow.name}" was marked as expected to fail (flow.fail), but it passed unexpectedly.`,
      );
    }
    return await finalizePassedFlowResult(rt, cassette);
  } catch (error) {
    const normalizedError = Predicate.isError(error) ? error : new Error(String(error));
    await handleCassetteOnFailure(cassette, normalizedError);
    return handleFlowBodyError(rt, normalizedError, softFailureError);
  }
}

export async function executeFlow(
  flow: FlowDefinition,
  driver: RawDriverService,
  config: EngineConfig,
): Promise<TestResult> {
  const start = Date.now();
  const skip = getFlowSkip(flow, config.platform);
  if (skip) return skip;

  const rt = setupFlowSession(flow, driver, config, start);
  const prepFailure = await prepareFlowExecution(rt);
  if (prepFailure) return prepFailure;

  const hookResult = await runBeforeEachHook(rt);
  if (hookResult) return hookResult;

  const result = await executeFlowBody(rt);
  await cleanupFlowResources(rt);
  await runAfterEachHook(rt, result);
  await captureWebPerfSnapshot(rt, result);

  if (config.driverType) {
    result.driverType = config.driverType;
  }
  result.timings = rt.flowTimer.snapshot();
  return result;
}
