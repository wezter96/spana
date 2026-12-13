import { ifTruthy, optionalItems } from "./compact.js";
import type { WebPerfSnapshot } from "../diagnostics/web-perf.js";
import { runEffectPromise } from "../effect/runtime.js";
import type { RawDriverService, LaunchOptions } from "../drivers/raw-driver.js";
import { formatError } from "../errors.js";
import { FlowSkippedError, isFlowSkippedError, type FlowDefinition } from "../api/flow.js";
import type { Platform } from "../schemas/selector.js";
import { Effect, Predicate } from "effect";
import { createPromiseApp } from "../api/app.js";
import { createPromiseExpect } from "../api/expect.js";
import { createFlowAgent, type AgentProviderConfig } from "../api/agent-fixture.js";
import { step as recordNamedStep, withActiveStepRecorder } from "../api/suite.js";
import { isInterruptibleFlow, registerNativeFlowRuntime } from "../api/native-runtime.js";
import { buildRichFlowTrace, writeRichTraceBundle } from "./trace-viewer.js";
import { mergeLaunchOptions } from "../drivers/launch-options.js";
import type { CoordinatorConfig } from "../smart/coordinator.js";
import type { Attachment, StepResult, ScenarioStepResult, FlowError } from "../report/types.js";
import type { ArtifactConfig, ProvConfig, StorybookConfig } from "../schemas/config.js";
import {
  captureArtifacts,
  flowArtifactDir,
  resolveArtifactConfig,
  safeArtifactName,
} from "./artifacts.js";
import { runDebugReplOnce } from "./debug-repl.js";
import { createStepRecorder } from "./step-recorder.js";
import { classifyError } from "../report/classify-error.js";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFailureBundle, writeFailureBundle } from "../report/failure-bundle.js";
import { SessionManager, createSessions } from "./session-manager.js";
import { getFlowSkip } from "./runner.js";
import { asOptNumber, isRecord } from "./type-guards.js";
import { executedSourceFiles, type CoverageEntry, type CoverageRange } from "./impact-map.js";
import {
  attachNetworkCassette,
  type AttachedCassette,
  type NetworkCassetteConfig,
} from "./network-cassette.js";

// Scripts and source maps fetched for --record-impact, shared by the flows of this process.
const impactScriptCache: Parameters<typeof executedSourceFiles>[1] = new Map();
import { parseWebHierarchy } from "../drivers/playwright-parser.js";
import { FlowTimer, type FlowTimings } from "./flow-timing.js";
import {
  buildPlaybackTraceFromSteps,
  startAndroidVideoRecorder,
  startCdpScreencastRecorder,
  startIosSimulatorVideoRecorder,
  type CdpScreencastLike,
  type PlaybackStepMarker,
  type VideoRecorderHandle,
} from "./video-recorder.js";

/** How long a timed-out Effect-native flow body may take to run its finalizers. */
const INTERRUPT_GRACE_MS = 10_000;

function isCdpScreencastCapable(channel: unknown): channel is CdpScreencastLike {
  return (
    isRecord(channel) &&
    typeof channel["sendCommand"] === "function" &&
    typeof channel["onEvent"] === "function"
  );
}

function toCoverageEntries(entries: unknown[]): CoverageEntry[] {
  const out: CoverageEntry[] = [];
  for (const entry of entries) {
    if (
      !isRecord(entry) ||
      typeof entry["url"] !== "string" ||
      !Array.isArray(entry["functions"])
    ) {
      continue;
    }
    const functions: Array<{ ranges: CoverageRange[] }> = [];
    for (const fn of entry["functions"]) {
      if (!isRecord(fn) || !Array.isArray(fn["ranges"])) continue;
      const ranges: CoverageRange[] = [];
      for (const r of fn["ranges"]) {
        if (!isRecord(r)) continue;
        const startOffset = asOptNumber(r["startOffset"]);
        const endOffset = asOptNumber(r["endOffset"]);
        const count = asOptNumber(r["count"]);
        if (startOffset !== undefined && endOffset !== undefined && count !== undefined) {
          ranges.push({ startOffset, endOffset, count });
        }
      }
      functions.push({ ranges });
    }
    out.push({ url: entry["url"], functions });
  }
  return out;
}

function buildPlaybackStepMarkers(steps: StepResult[]): PlaybackStepMarker[] {
  let cursorMs = 0;
  return steps.map((step, index) => {
    const startedAtMs = cursorMs;
    cursorMs += Math.max(1, step.durationMs);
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
      error: step.error,
      ...ifTruthy(tapPoint, (v) => ({ tapPoint: v })),
    };
  });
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
}

export interface EngineConfig {
  appId: string;
  platform: Platform;
  /** Underlying driver/engine label for reports (e.g. `"android-agent"`, `"uiautomator2"`, `"wda"`). */
  driverType?: string;
  coordinatorConfig: CoordinatorConfig;
  autoLaunch?: boolean;
  /** Capture a WebPerfSnapshot at the end of web flows (`spana test --profile`). */
  profiling?: boolean;
  flowTimeout?: number;
  /** Default timeout for `expect(fn).toPass()` / `expect.poll()`. Defaults to remaining flow timeout. */
  toPassTimeout?: number;
  /** Zero-based unique worker index across all workers/processes. */
  workerIndex?: number;
  /** Zero-based slot index within active parallel workers (`0..workers-1`). */
  parallelIndex?: number;
  artifactConfig?: ArtifactConfig;
  launchOptions?: LaunchOptions;
  hooks?: ProvConfig["hooks"];
  debugOnFailure?: boolean;
  updateBaselines?: boolean;
  storybook?: StorybookConfig;
  visualRegression?: ProvConfig["visualRegression"];
  replayCache?: ProvConfig["replayCache"];
  strictCache?: boolean;
  /** Record / replay this flow's backend calls (web). See `execution.web.networkCassette`. */
  networkCassette?: NetworkCassetteConfig;
  agent?: AgentProviderConfig;
}

export async function executeFlow(
  flow: FlowDefinition,
  driver: RawDriverService,
  config: EngineConfig,
): Promise<TestResult> {
  const start = Date.now();
  const { platform, coordinatorConfig, appId } = config;
  const skip = getFlowSkip(flow, platform);
  if (skip) return skip;
  const autoLaunch = flow.config.autoLaunch ?? config.autoLaunch ?? true;
  const timeout = flow.config.timeout ?? config.flowTimeout ?? 60_000;
  const artifactConfig = resolveArtifactConfig(config.artifactConfig, flow.config.artifacts);
  const stepRecorder = createStepRecorder(driver, artifactConfig, flow.name, platform);
  const launchOptions = mergeLaunchOptions(config.launchOptions, flow.config.launchOptions);

  // Merge per-flow defaults into coordinator config
  const flowDefaults = flow.config.defaults;
  // Screenshot diffs (`toMatchScreenshot`) go where the other artifacts go.
  const withOutputDir = { ...coordinatorConfig, outputDir: artifactConfig.outputDir };
  const mergedCoordinatorConfig = flowDefaults
    ? {
        ...withOutputDir,
        defaults: {
          ...coordinatorConfig.defaults,
          timeout: flowDefaults.waitTimeout ?? coordinatorConfig.defaults?.timeout,
          pollInterval: flowDefaults.pollInterval ?? coordinatorConfig.defaults?.pollInterval,
          settleTimeout: flowDefaults.settleTimeout ?? coordinatorConfig.defaults?.settleTimeout,
          initialPollInterval:
            flowDefaults.initialPollInterval ?? coordinatorConfig.defaults?.initialPollInterval,
        },
        waitForIdleTimeout: flowDefaults.waitForIdleTimeout ?? coordinatorConfig.waitForIdleTimeout,
        typingDelay: flowDefaults.typingDelay ?? coordinatorConfig.typingDelay,
        hierarchyCacheTtl: flowDefaults.hierarchyCacheTtl ?? coordinatorConfig.hierarchyCacheTtl,
      }
    : withOutputDir;

  const softFailures: unknown[] = [];
  const aggregateFailures = (hardFailure?: Error) => {
    const messages = softFailures.map(
      (error, i) => `${i + 1}. ${error instanceof Error ? error.message : String(error)}`,
    );
    return new AggregateError(
      hardFailure ? [hardFailure, ...softFailures] : softFailures,
      `${hardFailure ? `${hardFailure.message}\n` : ""}${softFailures.length} soft assertion(s) failed:\n${messages.join("\n")}`,
      { cause: hardFailure ?? softFailures[0] },
    );
  };
  const workerOffset = Number.parseInt(process.env.SPANA_WORKER_INDEX_OFFSET ?? "0", 10) || 0;
  const workerIndex = config.workerIndex ?? workerOffset;
  const parallelIndex = config.parallelIndex ?? workerIndex;

  const isExpectedToFail = (() => {
    const cond = flow.config.fail;
    if (!cond) return false;
    if (cond === true) return true;
    if (typeof cond === "object") {
      const platforms = [cond.platform ?? []].flat();
      return (
        (!platforms.length || platforms.includes(platform)) &&
        (!cond.env || Boolean(process.env[cond.env]))
      );
    }
    return false;
  })();

  const flowTags = flow.config.tags;
  const flowAnnotations = flow.config.annotations;
  const flowMeta = {
    flowFilePath: flow.sourcePath ?? "",
    flowName: flow.name,
    platform,
    updateBaselines: config.updateBaselines ?? false,
    flowDeadlineMs: start + timeout,
    toPassTimeout: config.toPassTimeout,
    recordSoftFailure: (error: unknown) => {
      softFailures.push(error);
    },
  };
  const effectiveAppId = flow.config.baseUrl ?? appId;
  const extraCleanups: Array<() => Promise<void>> = [];
  let lastActiveDriver: RawDriverService = driver;
  const getArtifactDriver = (): RawDriverService =>
    lastActiveDriver.domChannel?.isConnected?.() === false ? driver : lastActiveDriver;
  const app = createPromiseApp(driver, effectiveAppId, mergedCoordinatorConfig, stepRecorder, {
    platform,
    storybook: config.storybook,
    launchOptions,
    flowBaseUrl: flow.config.baseUrl,
    onRegisterCleanup: (fn) => extraCleanups.push(fn),
    onActiveDriver: (active) => {
      lastActiveDriver = active;
    },
    flowContext: flowMeta,
    visualRegression: config.visualRegression,
  });
  const expect = createPromiseExpect(
    driver,
    mergedCoordinatorConfig,
    stepRecorder,
    flowMeta,
    config.visualRegression,
  );
  // Mutable context so compiled Gherkin flows can attach scenarioSteps via __scenarioSteps
  const agent = createFlowAgent({
    flowName: flow.name,
    platform,
    app,
    cacheDir: config.replayCache?.dir,
    cacheMode: config.strictCache ? "strict" : config.replayCache?.mode,
    provider: config.agent,
  });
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
  const flowTimer = new FlowTimer({ sourcePath: flow.sourcePath });
  const flowAbort = new AbortController();
  const flowCtx: any = {
    app: flowTimer.instrument(app, "app"),
    expect: flowTimer.instrument(expect, "expect"),
    platform,
    workerIndex,
    parallelIndex,
    agent,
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
    flowBaseUrl: flow.config.baseUrl,
    onActiveDriver: (active: RawDriverService) => {
      lastActiveDriver = active;
    },
  });
  const sessionManager = new SessionManager();
  const sessions = createSessions(
    sessionManager,
    async (opts) => {
      const { makePlaywrightDriver } = await import("../drivers/playwright.js");
      const pwDriver = await runEffectPromise(
        makePlaywrightDriver({
          browser: opts.browser,
          headless: opts.headless ?? true,
          baseUrl: opts.baseUrl,
          storageState: opts.storageState,
          verboseLogging: opts.verboseLogging,
        }),
      );
      return pwDriver;
    },
    { parse: (raw: string) => parseWebHierarchy(raw) },
    { ...flowMeta, platform: "web" },
  );
  flowCtx.sessions = sessions;
  let videoRecorder: VideoRecorderHandle | undefined;
  let collectingCoverage = false;
  let recordingFinalized = false;
  const wantRecording = artifactConfig.video !== "off" || artifactConfig.playback;

  const captureCoverage = async (attachments: Attachment[], status: "passed" | "failed") => {
    if (!collectingCoverage || !driver.stopJSCoverage) return;
    collectingCoverage = false;
    try {
      const entries = await runEffectPromise(driver.stopJSCoverage());
      const dir = flowArtifactDir(artifactConfig, flow.name, platform);
      const path = join(dir, "js-coverage.json");
      writeFileSync(path, JSON.stringify(entries), "utf8");
      attachments.push({ name: "js-coverage", contentType: "application/json", path });
      if (artifactConfig.recordImpact) {
        // Mapped now, while the app server that serves the scripts and source maps is up.
        const appOrigin = /^https?:\/\//.test(effectiveAppId)
          ? new URL(effectiveAppId).origin
          : undefined;
        const files = await executedSourceFiles(toCoverageEntries(entries), impactScriptCache, {
          ...ifTruthy(appOrigin, (val) => ({ appOrigins: [val] })),
          ignoreScripts: artifactConfig.impactIgnoreScripts,
        });
        const impactPath = join(dir, "impact-sources.json");
        writeFileSync(impactPath, JSON.stringify({ files }), "utf8");
        attachments.push({
          name: "impact-sources",
          contentType: "application/json",
          path: impactPath,
        });
      }
    } catch (error) {
      if (status === "passed") throw error;
      console.warn(
        `Failed to capture JavaScript coverage: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const finalizeRecording = async (
    status: "passed" | "failed",
    attachments: Attachment[],
    steps: StepResult[],
    durationMs: number,
  ): Promise<void> => {
    if (recordingFinalized || !wantRecording) return;
    recordingFinalized = true;

    const keep =
      artifactConfig.video === "on" ||
      artifactConfig.playback ||
      (artifactConfig.video === "retain-on-failure" && status === "failed");

    const fileStem = safeArtifactName(flow.name);
    const outputDir = keep
      ? flowArtifactDir(artifactConfig, flow.name, platform)
      : artifactConfig.outputDir;

    let viewport: { width: number; height: number } | undefined;
    try {
      const info = await runEffectPromise(Effect.orDie(driver.getDeviceInfo));
      if (info.screenWidth > 0 && info.screenHeight > 0) {
        viewport = { width: info.screenWidth, height: info.screenHeight };
      }
    } catch {
      // viewport lookup best-effort
    }

    let stopRes: { playbackJsonPath?: string; videoPath?: string; frameCount: number } | undefined;
    if (videoRecorder) {
      try {
        stopRes = await videoRecorder.stop({
          keep,
          outputDir,
          fileStem,
          steps: buildPlaybackStepMarkers(steps),
          viewport,
        });
      } catch {
        // best-effort stop
      }
    }

    if (!keep) return;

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

    const fallbackTrace = buildPlaybackTraceFromSteps({
      flowName: flow.name,
      platform,
      durationMs,
      steps,
      viewport,
      videoPath: stopRes?.videoPath,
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
  };

  const writeRichTraceIfEnabled = async (
    status: "passed" | "failed",
    attachments: Attachment[],
    steps: StepResult[],
    durationMs: number,
    error?: { message: string; stack?: string },
  ): Promise<void> => {
    if (!artifactConfig.trace) return;
    try {
      const outDir = flowArtifactDir(artifactConfig, flow.name, platform);
      const [consoleLogs, jsErrors, har, domSnapshot] = await Promise.all([
        driver.getConsoleLogs
          ? runEffectPromise(Effect.orDie(driver.getConsoleLogs())).catch(() => [])
          : Promise.resolve([]),
        driver.getJSErrors
          ? runEffectPromise(Effect.orDie(driver.getJSErrors())).catch(() => [])
          : Promise.resolve([]),
        driver.getHAR
          ? runEffectPromise(Effect.orDie(driver.getHAR())).catch(() => undefined)
          : Promise.resolve(undefined),
        driver.dumpHierarchy
          ? runEffectPromise(Effect.orDie(driver.dumpHierarchy)).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);
      const richTrace = buildRichFlowTrace({
        flowName: flow.name,
        platform,
        status,
        durationMs,
        steps,
        consoleLogs,
        jsErrors,
        har,
        domSnapshot,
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
  };

  const buildFailureResult = async (error: unknown): Promise<TestResult> => {
    const attachments = await captureArtifacts(
      driver,
      artifactConfig,
      flow.name,
      platform,
      "failed",
    );
    await captureCoverage(attachments, "failed");
    const steps = stepRecorder.getSteps();
    const durationMs = Date.now() - start;
    await finalizeRecording("failed", attachments, steps, durationMs);
    const normalized = Predicate.isError(error) ? error : new Error(String(error));
    return {
      name: flow.name,
      platform,
      status: "failed",
      durationMs,
      error: classifyError(normalized, {
        flowFilePath: flow.sourcePath,
        fallbackStack: stepRecorder.getLastFailureStack?.(),
      }),
      attachments,
      steps,
      scenarioSteps: flowCtx.__scenarioSteps,
      ...ifTruthy(flowTags, (val) => ({ tags: val })),
      ...ifTruthy(flowAnnotations, (val) => ({ annotations: val })),
    };
  };

  if (driver.beginFlow) {
    try {
      await runEffectPromise(driver.beginFlow(flow.name));
    } catch (error) {
      return buildFailureResult(error);
    }
  }

  // Apply per-flow viewport, locale, and userAgent overrides in parallel before first navigation
  {
    const overrideOps: Array<Promise<unknown>> = [];
    if (
      (flow.config.viewport ||
        flow.config.deviceScaleFactor !== undefined ||
        flow.config.isMobile !== undefined ||
        flow.config.hasTouch !== undefined) &&
      driver.setViewport
    ) {
      const vp = flow.config.viewport;
      const baseWidth = vp?.width ?? mergedCoordinatorConfig.screenWidth ?? 1280;
      const baseHeight = vp?.height ?? mergedCoordinatorConfig.screenHeight ?? 720;
      overrideOps.push(
        runEffectPromise(
          driver.setViewport({
            width: baseWidth,
            height: baseHeight,
            deviceScaleFactor: vp?.deviceScaleFactor ?? flow.config.deviceScaleFactor,
            mobile: vp?.mobile ?? vp?.isMobile ?? flow.config.isMobile,
            isMobile: vp?.isMobile ?? vp?.mobile ?? flow.config.isMobile,
            hasTouch: vp?.hasTouch ?? flow.config.hasTouch,
          }),
        ),
      );
    }
    if ((flow.config.locale || flow.config.userAgent) && driver.setEmulation) {
      overrideOps.push(
        runEffectPromise(
          driver.setEmulation({
            ...ifTruthy(flow.config.locale, (v) => ({ locale: v })),
            ...ifTruthy(flow.config.userAgent, (v) => ({ userAgent: v })),
          }),
        ),
      );
    }
    if (overrideOps.length > 0) {
      try {
        await Promise.all(overrideOps);
      } catch (error) {
        return buildFailureResult(error);
      }
    }
  }

  if (artifactConfig.jsCoverage && platform === "web") {
    if (!driver.startJSCoverage || !driver.stopJSCoverage) {
      return buildFailureResult(
        new Error(
          "JavaScript coverage is not supported on web with the current driver; use Chromium with Playwright or direct CDP",
        ),
      );
    }
    try {
      await runEffectPromise(driver.startJSCoverage());
      collectingCoverage = true;
    } catch (error) {
      return buildFailureResult(error);
    }
  }

  if (wantRecording) {
    try {
      if (isCdpScreencastCapable(driver.domChannel)) {
        videoRecorder = await startCdpScreencastRecorder(driver.domChannel, {
          flowName: flow.name,
          platform,
          exportMp4: artifactConfig.video !== "off",
        });
      } else if (artifactConfig.video !== "off" && (platform === "android" || platform === "ios")) {
        const info = await runEffectPromise(Effect.orDie(driver.getDeviceInfo)).catch(
          () => undefined,
        );
        if (info?.deviceId) {
          const outDir = flowArtifactDir(artifactConfig, flow.name, platform);
          const videoOut = join(outDir, `${safeArtifactName(flow.name)}.mp4`);
          videoRecorder =
            platform === "android"
              ? startAndroidVideoRecorder(info.deviceId, { outputPath: videoOut })
              : startIosSimulatorVideoRecorder(info.deviceId, { outputPath: videoOut });
        }
      }
    } catch {
      // Recording startup is best-effort — never block test execution
    }
  }

  const buildRuntimeSkipResult = async (error: FlowSkippedError): Promise<TestResult> => {
    const steps = stepRecorder.getSteps();
    const durationMs = Date.now() - start;
    await finalizeRecording("passed", [], steps, durationMs);
    return {
      name: flow.name,
      platform,
      status: "skipped",
      modifier: "skip",
      ...ifTruthy(error.reason, (v) => ({ skipReason: v })),
      durationMs,
      steps,
      scenarioSteps: flowCtx.__scenarioSteps,
      ...ifTruthy(flowTags, (val) => ({ tags: val })),
      ...ifTruthy(flowAnnotations, (val) => ({ annotations: val })),
    };
  };

  flowTimer.add("setupMs", Date.now() - start);
  // beforeEach hook — if it throws, abort without running the flow (unless runtime skip)
  if (config.hooks?.beforeEach) {
    const hookStarted = performance.now();
    try {
      const beforeEach = config.hooks.beforeEach;
      await flowTimer.userCode(() =>
        beforeEach({
          app,
          expect,
          platform,
          workerIndex,
          parallelIndex,
          skip: skipRuntime,
        }),
      );
    } catch (error) {
      if (isFlowSkippedError(error)) {
        return buildRuntimeSkipResult(error);
      }
      return buildFailureResult(error);
    } finally {
      flowTimer.add("hooksMs", performance.now() - hookStarted);
    }
  }

  let result: TestResult;
  let cassette: AttachedCassette | undefined;
  let softFailureError: Error | undefined;
  let flowTimeoutHandle: ReturnType<typeof setTimeout> | undefined;

  try {
    // Before the first navigation, so the page's first API calls are recorded / replayed too.
    if (config.networkCassette && platform === "web") {
      cassette = await attachNetworkCassette(
        app,
        config.networkCassette,
        `${flow.sourcePath ?? ""}::${flow.name}`,
      );
    }
    if (autoLaunch) {
      await flowTimer.phase("bodyMs", () => flowCtx.app.launch());
    }

    await flowTimer.phase("bodyMs", () => {
      let timedOut: Error | undefined;
      const body = withActiveStepRecorder(stepRecorder, () =>
        flowTimer.userCode(() => flow.fn(flowCtx)),
      );
      // Once timed out, the body's own settlement (an interruption) reports as the timeout.
      const guardedBody = body.then(
        (value) => {
          if (timedOut) throw timedOut;
          return value;
        },
        (error: unknown) => {
          throw timedOut ?? error;
        },
      );
      return Promise.race([
        guardedBody,
        new Promise<never>((_, reject) => {
          flowTimeoutHandle = setTimeout(() => {
            const error = new Error(`Flow "${flow.name}" timed out after ${timeout}ms`);
            timedOut = error;
            flowAbort.abort(error);
            if (!isInterruptibleFlow(flow.fn)) {
              reject(error);
              return;
            }
            // Effect bodies interrupt on the signal: wait (bounded) for their finalizers, so
            // artifacts, teardown and the next flow never race a cleanup still in progress.
            const grace = setTimeout(() => reject(error), INTERRUPT_GRACE_MS);
            void body.then(
              () => clearTimeout(grace),
              () => clearTimeout(grace),
            );
          }, timeout);
        }),
      ]);
    });
    if (softFailures.length > 0) {
      softFailureError = aggregateFailures();
      throw softFailureError;
    }

    if (isExpectedToFail) {
      throw new Error(
        `Flow "${flow.name}" was marked as expected to fail (flow.fail), but it passed unexpectedly.`,
      );
    }

    agent.finalize(true);
    if (cassette?.stats.missed.length) {
      throw new Error(
        `networkCassette replay has no recording for ${cassette.stats.missed.length} call(s), e.g. ${cassette.stats.missed[0]}. Record again with mode "record" or "auto".`,
      );
    }
    cassette?.save();
    await cassette?.detach();
    const artifactsStarted = performance.now();
    const attachments = await captureArtifacts(
      driver,
      artifactConfig,
      flow.name,
      platform,
      "passed",
    );
    await captureCoverage(attachments, "passed");
    const steps = stepRecorder.getSteps();
    const durationMs = Date.now() - start;
    await finalizeRecording("passed", attachments, steps, durationMs);
    await writeRichTraceIfEnabled("passed", attachments, steps, durationMs);
    flowTimer.add("artifactsMs", performance.now() - artifactsStarted);

    result = {
      name: flow.name,
      platform,
      status: "passed",
      durationMs,
      attachments,
      steps,
      scenarioSteps: flowCtx.__scenarioSteps,
      ...ifTruthy(flowTags, (val) => ({ tags: val })),
      ...ifTruthy(flowAnnotations, (val) => ({ annotations: val })),
    };
  } catch (error) {
    if (cassette) {
      // A replay miss usually fails the flow before the check above: name it in the failure.
      if (cassette.stats.missed.length > 0 && Predicate.isError(error)) {
        error.message += `\n(networkCassette replay had no recording for ${cassette.stats.missed.length} call(s), e.g. ${cassette.stats.missed[0]})`;
      }
      await cassette.detach();
    }
    if (isFlowSkippedError(error)) {
      result = await buildRuntimeSkipResult(error);
    } else {
      const isUnexpectedPass =
        isExpectedToFail &&
        Predicate.isError(error) &&
        error.message.includes("was marked as expected to fail (flow.fail)");
      if (isExpectedToFail && !isUnexpectedPass) {
        agent.finalize(true);
        const steps = stepRecorder.getSteps();
        const durationMs = Date.now() - start;
        result = {
          name: flow.name,
          platform,
          status: "passed",
          durationMs,
          steps,
          scenarioSteps: flowCtx.__scenarioSteps,
          ...ifTruthy(flowTags, (val) => ({ tags: val })),
          annotations: [
            ...optionalItems(flowAnnotations),
            {
              type: "fail",
              description: Predicate.isError(error) ? error.message : String(error),
            },
          ],
        };
      } else {
        agent.finalize(false);
        const failArtifactsStarted = performance.now();
        const artifactDriver = getArtifactDriver();
        const attachments = await captureArtifacts(
          artifactDriver,
          artifactConfig,
          flow.name,
          platform,
          "failed",
        );
        await captureCoverage(attachments, "failed");
        const steps = stepRecorder.getSteps();
        const durationMs = Date.now() - start;
        await finalizeRecording("failed", attachments, steps, durationMs);

        const normalized = Predicate.isError(error) ? error : new Error(String(error));
        const flowError =
          softFailures.length > 0 && error !== softFailureError
            ? aggregateFailures(normalized)
            : normalized;
        await writeRichTraceIfEnabled("failed", attachments, steps, durationMs, {
          message: flowError.message,
          stack: flowError.stack,
        });
        flowTimer.add("artifactsMs", performance.now() - failArtifactsStarted);
        result = {
          name: flow.name,
          platform,
          status: "failed",
          durationMs,
          error: classifyError(flowError, {
            flowFilePath: flow.sourcePath,
            fallbackStack: stepRecorder.getLastFailureStack?.(),
          }),
          attachments,
          steps,
          scenarioSteps: flowCtx.__scenarioSteps,
          ...ifTruthy(flowTags, (val) => ({ tags: val })),
          ...ifTruthy(flowAnnotations, (val) => ({ annotations: val })),
        };

        // Write structured failure bundle alongside artifacts
        if (artifactConfig.captureOnFailure && result.error) {
          try {
            const artDir = join(
              artifactConfig.outputDir,
              `${
                flow.name
                  .replaceAll(/[^a-zA-Z0-9-_]/g, "_")
                  .replaceAll(/_+/g, "_")
                  .slice(0, 80) || "artifact"
              }-${platform}`,
            );
            const bundle = createFailureBundle(
              flow.name,
              platform,
              stepRecorder.getSteps(),
              result.error,
              artDir,
              attachments,
              flow.sourcePath,
            );
            writeFailureBundle(bundle, artDir);
          } catch {
            // Bundle writing is best-effort — don't block test execution
          }
        }

        if (config.debugOnFailure) {
          await runDebugReplOnce({
            app,
            expect,
            driver,
            error: flowError,
            flowName: flow.name,
            platform,
            parseHierarchy: coordinatorConfig.parse,
          });
        }
      }
    }
  } finally {
    if (flowTimeoutHandle !== undefined) {
      clearTimeout(flowTimeoutHandle);
    }
  }

  // Clean up all secondary contexts created via app.newContext() and secondary sessions
  for (const cleanup of extraCleanups.toReversed()) {
    try {
      await cleanup();
    } catch {
      // Best-effort cleanup — don't mask the primary result
    }
  }
  try {
    await sessionManager.disconnectAll();
  } catch {
    // Best-effort cleanup — don't mask the primary result
  }

  // afterEach hook — always runs, errors are warnings only
  if (config.hooks?.afterEach) {
    try {
      await config.hooks.afterEach({
        app,
        expect,
        platform,
        workerIndex,
        parallelIndex,
        result,
      });
    } catch (hookError) {
      console.warn(`afterEach hook failed: ${formatError(hookError)}`);
    }
  }

  if (config.profiling && platform === "web") {
    try {
      const { WEB_PERF_SNAPSHOT_EXPR } = await import("../diagnostics/web-perf.js");
      const snap = await app
        .evaluate<WebPerfSnapshot | null>(WEB_PERF_SNAPSHOT_EXPR)
        .catch(() => null);
      if (snap && snap.url && snap.url !== "about:blank") {
        result.webPerf = {
          ...snap,
          flowName: flow.name,
          ...ifTruthy(flow.sourcePath, (v) => ({ flowFile: v })),
        };
      }
    } catch {
      // Best-effort: profiling must never break a passing flow.
    }
  }

  if (config.driverType) {
    result.driverType = config.driverType;
  }
  result.timings = flowTimer.snapshot();
  return result;
}
