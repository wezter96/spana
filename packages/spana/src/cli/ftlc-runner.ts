import { buildInjectedCallScript, SPANA_INJECTED_RUNTIME_SCRIPT } from "../channels/dom-channel.js";
import type { FlowDefinition } from "../api/flow.js";
import { ifDefined } from "../core/compact.js";
import type { TestResult } from "../core/engine.js";
import { findFtlcBinary, runCdpBatchWithFtlc, type FtlcCdpBatchPlan } from "../core/ftlc-accel.js";
import { findBloodBrowserBinary } from "../drivers/blood-browser.js";
import { resolveCdpBrowserLaunchSpec } from "../drivers/cdp-browser-launch.js";
import type { StepResult } from "../report/types.js";
import {
  isBloodBrowser,
  isObscura,
  resolveWebEngine,
  type PrelaunchedWebBrowser,
} from "../runtime/web-prelaunch.js";
import { startSharedWebServers } from "../runtime/web-server.js";
import type { ProvConfig } from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";
import type { TestCommandOptions } from "./test-command-types.js";

function hasAnyHooks(config: ProvConfig): boolean {
  const hooks = config.hooks;
  return Boolean(
    hooks?.beforeAll ||
    hooks?.afterAll ||
    hooks?.beforeEach ||
    hooks?.afterEach ||
    hooks?.beforeWorker ||
    hooks?.afterWorker,
  );
}

/** Check whether run-level options and config allow native FTLC batch execution. */
export function isFtlcBatchConfigEligible(
  opts: TestCommandOptions,
  config: ProvConfig,
  platforms: readonly Platform[],
): boolean {
  if (config.execution?.ftlc?.enabled === false) return false;
  if (platforms.length !== 1 || platforms[0] !== "web") return false;
  if (resolveWebEngine(config) !== "cdp" || isObscura(config)) return false;
  const web = config.execution?.web;
  if (web?.headless === false || web?.cdpPipe || web?.profiling) return false;
  if (opts.device || opts.debugOnFailure || opts.filmstrip || opts.trace || opts.profile) {
    return false;
  }
  if (opts.jsCoverage || opts.recordImpact || opts.virtualClock) return false;
  if (process.env["SPANA_QUEUE_URL"]) return false;
  const artifacts = config.artifacts;
  if (
    artifacts?.stepFrames?.enabled ||
    artifacts?.trace ||
    artifacts?.jsCoverage ||
    artifacts?.recordImpact ||
    artifacts?.har ||
    (artifacts?.video && artifacts.video !== "off")
  ) {
    return false;
  }
  if (config.profiling?.enabled || config.defaults?.virtualClock) return false;
  if ((opts.retries ?? config.defaults?.retries ?? 0) > 0) return false;
  if (hasAnyHooks(config)) return false;
  return true;
}

/** Check whether every selected flow carries a static `compiledPlan` eligible for FTLC. */
export function areFlowsFtlcEligible(flows: readonly FlowDefinition[]): boolean {
  return (
    flows.length > 0 &&
    flows.every(
      (f) =>
        f.compiledPlan !== undefined &&
        !f.config.fail &&
        !(f.config.retries && f.config.retries > 0),
    )
  );
}

export function resolveBaseWebUrl(config: ProvConfig): string {
  const raw = config.apps?.web?.url;
  if (typeof raw === "function") return raw({ workerIndex: 0, parallelIndex: 0 });
  return raw ?? "about:blank";
}

export function resolveFlowUrl(baseUrl: string, flowUrl: string | undefined): string {
  if (!flowUrl) return baseUrl;
  try {
    return new URL(flowUrl, baseUrl !== "about:blank" ? baseUrl : undefined).toString();
  } catch {
    return flowUrl;
  }
}

export function classifyBatchError(
  msg: string,
): "text-mismatch" | "element-not-visible" | "element-not-found" | "timeout" | "driver-error" {
  const lower = msg.toLowerCase();
  if (lower.includes("expected ")) return "text-mismatch";
  if (lower.includes("not visible") || lower.includes("still visible"))
    return "element-not-visible";
  if (lower.includes("not found")) return "element-not-found";
  if (lower.includes("timeout") || lower.includes("never ready")) return "timeout";
  return "driver-error";
}

export function buildStepPlaceholders(stepCount: number, ok: boolean): StepResult[] {
  if (stepCount <= 0) return [];
  return Array.from({ length: stepCount }, (_, idx) => ({
    command: idx + 1 === stepCount && !ok ? "batch" : "batch-op",
    status: idx + 1 === stepCount && !ok ? ("failed" as const) : ("passed" as const),
    durationMs: 0,
  }));
}

interface FtlcBatchExecutionOutcome {
  readonly kind: "ran";
  readonly results: TestResult[];
  readonly passed: number;
  readonly failed: number;
  readonly totalDurationMs: number;
  readonly bailedOut: boolean;
}

interface FtlcBatchUnavailableOutcome {
  readonly kind: "unavailable";
  readonly required: boolean;
  readonly message: string;
}

export type FtlcBatchRunResult = FtlcBatchExecutionOutcome | FtlcBatchUnavailableOutcome | null;

export async function runFtlcBatchFlows(params: {
  opts: TestCommandOptions;
  config: ProvConfig;
  configDir: string;
  flows: readonly FlowDefinition[];
  prelaunchedWeb?: PrelaunchedWebBrowser | undefined;
}): Promise<FtlcBatchRunResult> {
  const { opts, config, configDir, flows, prelaunchedWeb } = params;
  const ftlcCfg = config.execution?.ftlc;
  const required = ftlcCfg?.enabled === true;
  const bin = findFtlcBinary(ftlcCfg?.binaryPath);
  if (!bin) {
    return {
      kind: "unavailable",
      required,
      message:
        "FTLC runner requested (--ftlc / execution.ftlc.enabled: true), but spana-ftlc was not found. Run `spana install ftlc`.",
    };
  }

  const web = config.execution?.web;
  const desiredBrowsers = Math.max(1, ftlcCfg?.browsers ?? 1);
  const desiredWorkers = Math.max(1, opts.workers ?? config.defaults?.workers ?? 1);
  const baseUrl = resolveBaseWebUrl(config);
  const defaultTimeoutMs = config.defaults?.waitTimeout ?? 5_000;
  const contextIsolation = web?.contextIsolation ?? "fresh";
  const readyExpression =
    flows.find((f) => f.compiledPlan?.readyExpression)?.compiledPlan?.readyExpression ??
    web?.readyExpression ??
    "document.readyState !== 'loading'";

  let ownedHandle: { close(): Promise<void>; browserWsUrl: string } | undefined;
  const startedServers = await startSharedWebServers(config.webServer, configDir);
  try {
    let cdpUrls: string[] | undefined;
    let browserBin: string | undefined;
    let browserArgs: string[] | undefined;
    let addNoStartupWindow = true;

    if (web?.cdpUrl) {
      cdpUrls = [web.cdpUrl];
    } else if (desiredBrowsers === 1 && prelaunchedWeb?.cdpBrowserPromise) {
      ownedHandle = await prelaunchedWeb.cdpBrowserPromise;
      cdpUrls = [ownedHandle.browserWsUrl];
    } else {
      if (prelaunchedWeb?.ownsBrowser) {
        await prelaunchedWeb.browserPromise.then((b) => b?.close?.()).catch(() => {});
        await prelaunchedWeb.cdpBrowserPromise?.then((h) => h.close()).catch(() => {});
      }
      if (isBloodBrowser(config)) {
        browserBin = web?.executablePath ?? findBloodBrowserBinary();
        if (!browserBin) {
          return {
            kind: "unavailable",
            required,
            message:
              'engine "blood-browser": the blood-browser binary was not found. Run `spana install blood-browser`.',
          };
        }
        browserArgs = web?.args ?? [];
      } else {
        const spec = await resolveCdpBrowserLaunchSpec({
          ...ifDefined(web?.executablePath, (v) => ({ executablePath: v })),
          ...ifDefined(web?.chromiumBinary, (v) => ({ chromiumBinary: v })),
          headless: true,
          ...ifDefined(web?.chromiumSandbox, (v) => ({ chromiumSandbox: v })),
          ...ifDefined(web?.gpu, (v) => ({ gpu: v })),
          webgpu: web?.webgpu,
          extensions: web?.extensions,
          args: web?.args,
        });
        browserBin = spec.executablePath;
        browserArgs = spec.args;
        addNoStartupWindow = true;
      }
    }

    const planFlows = flows.map((f, idx) => {
      const plan = f.compiledPlan;
      if (!plan) {
        throw new Error(`Internal error: flow "${f.name}" lacks compiledPlan`);
      }
      const timeoutMs = plan.timeoutMs ?? defaultTimeoutMs;
      const resolvedUrl = resolveFlowUrl(baseUrl, plan.url ?? f.config.url);
      return {
        id: idx,
        ...(resolvedUrl ? { url: resolvedUrl } : {}),
        evalExpr: buildInjectedCallScript("runBatch", plan.ops, timeoutMs),
        stepCount: plan.ops.length,
      };
    });

    const batchPlan: FtlcCdpBatchPlan = {
      url: planFlows[0]?.url ?? baseUrl,
      ...(cdpUrls ? { cdpUrls } : {}),
      ...(browserBin ? { browserBin } : {}),
      ...(browserArgs ? { browserArgs } : {}),
      addNoStartupWindow,
      browsers: desiredBrowsers,
      workers: desiredWorkers,
      ...(opts.bail ? { bail: opts.bail } : {}),
      contextIsolation,
      ...(web?.hydratedResetScript ? { hydratedResetScript: web.hydratedResetScript } : {}),
      readyExpression,
      readyTimeoutMs: web?.navigationTimeout ?? 10_000,
      runtimeScript: SPANA_INJECTED_RUNTIME_SCRIPT,
      flows: planFlows,
    };

    const ftlcRes = await runCdpBatchWithFtlc(batchPlan, bin);
    if (!ftlcRes) {
      return {
        kind: "unavailable",
        required,
        message: "FTLC runner exited without a valid result payload.",
      };
    }

    const results: TestResult[] = [];
    let passed = 0;
    let failed = 0;
    const outcomesById = new Map((ftlcRes.results ?? []).map((o) => [o.id, o]));
    for (let i = 0; i < flows.length; i++) {
      const flowDef = flows[i];
      if (!flowDef) continue;
      const outcome = outcomesById.get(i);
      if (!outcome) {
        if (opts.bail && failed >= opts.bail) continue;
        failed++;
        const errMsg = ftlcRes.firstError ?? "FTLC worker did not execute flow";
        results.push({
          name: flowDef.name,
          platform: "web",
          status: "failed",
          durationMs: 0,
          steps: [],
          error: { message: errMsg, category: classifyBatchError(errMsg) },
        });
        continue;
      }
      if (outcome.ok) {
        passed++;
        results.push({
          name: flowDef.name,
          platform: "web",
          status: "passed",
          durationMs: outcome.durationMs,
          steps: buildStepPlaceholders(outcome.steps, true),
        });
      } else {
        failed++;
        const errMsg = outcome.error || "FTLC batch failed";
        results.push({
          name: flowDef.name,
          platform: "web",
          status: "failed",
          durationMs: outcome.durationMs,
          steps: buildStepPlaceholders(outcome.steps, false),
          error: { message: errMsg, category: classifyBatchError(errMsg) },
        });
      }
    }

    return {
      kind: "ran",
      results,
      passed,
      failed,
      totalDurationMs: Math.round(ftlcRes.wallMs ?? 0),
      bailedOut: Boolean(opts.bail && failed >= opts.bail && results.length < flows.length),
    };
  } finally {
    if (ownedHandle) {
      await ownedHandle.close().catch(() => {});
    }
    await startedServers.stopAll();
  }
}
