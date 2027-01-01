import { installFlowApiResolver } from "./flow-api-resolver.js";
import { Predicate } from "effect";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FlowDefinition } from "../api/flow.js";
import type { TestResult } from "../core/engine.js";
import type { ShardOptions } from "../core/runner.js";
import type { SchedulingConfig, UnitClaim } from "../core/scheduling.js";
import { unitClaim } from "../core/scheduling.js";
import { ifDefined, ifTruthy, optionalItems, whenObj } from "../core/compact.js";
import { isRecord } from "../core/type-guards.js";
import { planProcessPool } from "../core/process-plan.js";
import type { ProvConfig } from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";
import { withWorkerServers } from "../runtime/web-server.js";
import { loadConfig } from "./config-loader.js";
import { resolveDefaultWorkers } from "./default-workers.js";

export interface TestCommandOptions {
  platforms: Platform[];
  tags?: string[] | undefined;
  grep?: string | undefined;
  grepInvert?: string | undefined;
  passWithNoTests?: boolean;
  reporter?: string | undefined;
  configPath?: string | undefined;
  flowPath?: string | undefined;
  /** Multiple positional flow file/directory paths passed on CLI. */
  flowPaths?: string[] | undefined;
  retries?: number | undefined;
  device?: string | undefined;
  driver?: "local" | "appium" | undefined;
  appiumUrl?: string | undefined;
  appiumAutoStart?: boolean;
  capsPath?: string | undefined;
  capsJson?: string | undefined;
  noProviderReporting?: boolean;
  validateConfigOnly?: boolean;
  shard?: ShardOptions | undefined;
  /** Portable JSON timings file or directory of shard timing files for balanced `--shard` & longest-first scheduling. */
  timingsFile?: string | undefined;
  /** Write/merge observed per-flow durations into a portable JSON manifest after run completion. */
  writeTimingsFile?: string | undefined;
  bail?: number | undefined;
  debugOnFailure?: boolean;
  quiet?: boolean;
  parallel?: boolean;
  workers?: number | undefined;
  /** Number of isolated OS processes sharing a dynamic longest-first queue (`--processes M`). */
  processes?: number | undefined;
  /** Override `execution.web.maxContextsPerBrowser` (`--max-contexts-per-browser`). */
  maxContextsPerBrowser?: number | undefined;
  /** Turn on `defaults.virtualClock` (`--virtual-clock`); a config object keeps its settings. */
  virtualClock?: boolean;
  /** Override web browser target (`chromium` | `firefox` | `webkit` | `safari`). */
  browser?: "chromium" | "firefox" | "webkit" | "safari" | undefined;
  devices?: string[] | undefined;
  verbose?: boolean;
  lastFailed?: boolean;
  changed?: boolean;
  /** Git base ref for pluggable CI test filters (e.g. `origin/main`). */
  changedSince?: string | undefined;
  /** Enforce deterministic replay cache without invoking LLM executors. */
  strictCache?: boolean;
  /** Ignore replay recordings and run agent steps live (`--no-cache`); still records after verification. */
  noCache?: boolean;
  /** Replay cache directory (`--cache-dir`), overrides `replayCache.dir`. */
  cacheDir?: string;
  watch?: boolean;
  updateBaselines?: boolean;
  jsCoverage?: boolean;
  /** Record each flow's executed app sources into `.spana/impact-map.json` (implies jsCoverage). */
  recordImpact?: boolean;
  /** Run web browser in headed mode (overrides `execution.web.headless`). */
  headed?: boolean;
  /** Enable Playwright-style interactive `trace.json` + `trace-viewer.html` generation. */
  trace?: boolean;
  /** Capture every-step frames and write suite-wide `filmstrip.html` (`--filmstrip` / `--step-frames`). */
  filmstrip?: boolean;
  /** Enable built-in browser web-app performance profiling (`--profile`). */
  profile?: boolean;
  /** Override `execution.resultCache.enabled` (`--result-cache` / `--no-result-cache`). */
  resultCache?: boolean;
  /** Override `execution.ftlc.enabled` (`--ftlc` / `--no-ftlc`). */
  ftlc?: boolean;
  /** Named projects to run (expands transitive `dependencies`). */
  projects?: string[] | undefined;
  /** Dry-run: list matching flows without launching browsers/devices. */
  listOnly?: boolean;
  /** Emit JSON output for `spana list`. */
  json?: boolean;
  /** Working directory for config discovery, relative paths, and git filters (defaults to `process.cwd()`). */
  cwd?: string;
}

/** Structured result returned by `runTestCommandWithResult()`. */
export interface TestCommandResult {
  success: boolean;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  flaky: number;
  durationMs: number;
  results: TestResult[];
}

interface ExecutionContext {
  config: ProvConfig;
  configPath?: string;
  configDir: string;
  executionMode: string;
  resolveFromConfig: (p: string) => string;
}

export interface LoadedFlowSource {
  sourcePath: string;
  flow: FlowDefinition;
}

export interface RunTestCommandOnceResult {
  success: boolean;
  watchRoots: string[];
  summary: TestCommandResult;
}

export interface TextRedactor {
  redact: (value: string) => string;
}

/**
 * Resolve Spana's own CLI entrypoint independent of `process.argv[1]` so calling
 * `runTestCommand({ processes: N })` in-process from Vitest / Bun test / Node scripts
 * spawns Spana's CLI rather than re-invoking the host test runner (1.23).
 */
export function resolveSpanaCliEntrypoint(): string | undefined {
  const candidates = [
    new URL("./cli.js", import.meta.url),
    new URL("../cli.js", import.meta.url),
    new URL("./index.ts", import.meta.url),
    new URL("../cli/index.ts", import.meta.url),
  ];
  for (const url of candidates) {
    try {
      const candidatePath = fileURLToPath(url);
      if (existsSync(candidatePath)) return candidatePath;
    } catch {
      // ignore invalid URL
    }
  }
  return process.argv[1];
}

export function emptyTestCommandResult(success: boolean, durationMs = 0): TestCommandResult {
  return {
    success,
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    flaky: 0,
    durationMs,
    results: [],
  };
}

export function summarizeTestResults(
  results: TestResult[],
  durationMs: number,
  successOverride?: boolean,
): TestCommandResult {
  const passed = results.filter((r) => r.status === "passed").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const flaky = results.filter((r) => r.flaky).length;
  return {
    success: successOverride ?? failed === 0,
    total: results.length,
    passed,
    failed,
    skipped,
    flaky,
    durationMs,
    results,
  };
}

const VALID_DRIVERS = new Set(["local", "appium"]);
const VALID_BROWSERS = new Set(["chromium", "firefox", "webkit", "safari"]);

/** Parse a numeric CLI flag without accepting blank strings as zero. */
export function parseNumericCliOption(value: string): number {
  return value.trim() === "" ? Number.NaN : Number(value);
}

function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 1;
}

function isValidShard(shard: ShardOptions): boolean {
  return (
    isPositiveInteger(shard.current) &&
    isPositiveInteger(shard.total) &&
    shard.current <= shard.total
  );
}

function validateDriverAndBrowser(opts: TestCommandOptions): string | null {
  const driver: string | undefined = opts.driver;
  if (driver && !VALID_DRIVERS.has(driver)) {
    return `Unknown --driver value "${driver}". Use "local" or "appium".`;
  }
  const browser: string | undefined = opts.browser;
  if (browser && !VALID_BROWSERS.has(browser)) {
    return `Unknown --browser value "${browser}". Use "chromium", "firefox", "webkit", or "safari".`;
  }
  return null;
}

function validateNumericOptions(opts: TestCommandOptions): string | null {
  if (opts.workers !== undefined && !isPositiveInteger(opts.workers)) {
    return "Invalid --workers value. Use a positive integer.";
  }
  if (opts.retries !== undefined && !(Number.isInteger(opts.retries) && opts.retries >= 0)) {
    return "Invalid --retries value. Use a non-negative integer.";
  }
  if (opts.processes !== undefined && !isPositiveInteger(opts.processes)) {
    return "Invalid --processes value. Use a positive integer.";
  }
  if (opts.maxContextsPerBrowser !== undefined && !isPositiveInteger(opts.maxContextsPerBrowser)) {
    return "Invalid --max-contexts-per-browser value. Use a positive integer.";
  }
  if (opts.shard && !isValidShard(opts.shard)) {
    return "Invalid shard config. Use { current, total } with 1 <= current <= total.";
  }
  if (opts.bail !== undefined && !isPositiveInteger(opts.bail)) {
    return "Invalid bail config. Use a positive integer.";
  }
  return null;
}

function validateFlagConflicts(opts: TestCommandOptions): string | null {
  const conflicts: ReadonlyArray<readonly [unknown, string]> = [
    [
      opts.parallel && opts.device,
      "Cannot use --parallel with --device. Remove --device to auto-discover all devices.",
    ],
    [
      opts.devices && opts.device,
      "Cannot use --devices with --device. Use --devices for multi-device selection.",
    ],
    [
      opts.device && opts.workers,
      "Cannot use --workers with --device. --device targets a single device.",
    ],
    [opts.watch && opts.validateConfigOnly, "Cannot use --watch with --validate-config."],
    [
      opts.strictCache && opts.noCache,
      "Cannot use --strict-cache with --no-cache: strict mode needs the recordings --no-cache ignores.",
    ],
  ];
  return conflicts.find(([broken]) => Boolean(broken))?.[1] ?? null;
}

export function validateOptions(opts: TestCommandOptions): string | null {
  return (
    validateDriverAndBrowser(opts) ?? validateNumericOptions(opts) ?? validateFlagConflicts(opts)
  );
}

function applyArtifactOverrides(
  config: ProvConfig,
  opts: TestCommandOptions,
  resolveFromConfig: (p: string) => string,
): void {
  if (process.env.SPANA_OUTPUT_DIR) {
    config.artifacts = { ...config.artifacts, outputDir: process.env.SPANA_OUTPUT_DIR };
  } else if (config.artifacts?.outputDir) {
    config.artifacts.outputDir = resolveFromConfig(config.artifacts.outputDir);
  }
  if (opts.jsCoverage) {
    config.artifacts = { ...config.artifacts, jsCoverage: true };
  }
  const cassette = config.execution?.web?.networkCassette;
  if (cassette?.dir) cassette.dir = resolveFromConfig(cassette.dir);
  if (opts.recordImpact) {
    config.artifacts = { ...config.artifacts, jsCoverage: true, recordImpact: true };
  }
  // Studio starts the normal CLI with the original config, including hooks
  // and project definitions that cannot round-trip through a JSON file.
  const studioOutput = process.env.SPANA_STUDIO_OUTPUT;
  if (studioOutput) {
    config.artifacts = {
      ...config.artifacts,
      outputDir: studioOutput,
      captureOnSuccess: process.env.SPANA_STUDIO_SHOTS === "1",
      captureOnFailure: true,
      screenshot: true,
      captureSteps: process.env.SPANA_STUDIO_STEPS === "1",
      video: process.env.SPANA_STUDIO_VIDEO === "1" ? "on" : "off",
    };
  }
  if (opts.trace) {
    config.artifacts = { ...config.artifacts, trace: true };
  }
}

/** Fold `--strict-cache` / `--no-cache` / `--cache-dir` into `config.replayCache`. */
export function applyReplayCacheOverrides(config: ProvConfig, opts: TestCommandOptions): void {
  const mode = opts.strictCache ? "strict" : opts.noCache ? "refresh" : undefined;
  if (!mode && !opts.cacheDir) return;
  config.replayCache = {
    ...config.replayCache,
    ...ifTruthy(mode, (m) => ({ mode: m })),
    ...ifTruthy(opts.cacheDir, (dir) => ({ dir })),
  };
}

function applyWebAndCacheOverrides(config: ProvConfig, opts: TestCommandOptions): ProvConfig {
  if (opts.browser || opts.headed || opts.maxContextsPerBrowser || process.env.SPANA_WARM_SCOPE) {
    config.execution = {
      ...config.execution,
      web: {
        ...config.execution?.web,
        ...ifTruthy(opts.browser, (v) => ({ browser: v })),
        ...whenObj(opts.headed, { headless: false }),
        ...ifDefined(opts.maxContextsPerBrowser, (v) => ({ maxContextsPerBrowser: v })),
        ...ifTruthy(process.env.SPANA_WARM_SCOPE, (v) => ({ warmBrowserScope: v })),
      },
    };
  }
  if (opts.virtualClock) {
    config.defaults = { ...config.defaults, virtualClock: config.defaults?.virtualClock || true };
  }
  applyReplayCacheOverrides(config, opts);
  let nextConfig = config;
  if (opts.filmstrip) {
    nextConfig = {
      ...nextConfig,
      artifacts: {
        ...nextConfig.artifacts,
        stepFrames: { ...nextConfig.artifacts?.stepFrames, enabled: true },
      },
    };
  }
  if (opts.resultCache !== undefined) {
    nextConfig = {
      ...nextConfig,
      execution: {
        ...nextConfig.execution,
        resultCache: { ...nextConfig.execution?.resultCache, enabled: opts.resultCache },
      },
    };
  }
  if (opts.ftlc !== undefined) {
    nextConfig = {
      ...nextConfig,
      execution: {
        ...nextConfig.execution,
        ftlc: { ...nextConfig.execution?.ftlc, enabled: opts.ftlc },
      },
    };
  } else if (process.env["SPANA_FTLC"] === "0") {
    nextConfig = {
      ...nextConfig,
      execution: {
        ...nextConfig.execution,
        ftlc: { ...nextConfig.execution?.ftlc, enabled: false },
      },
    };
  }
  if (opts.profile) {
    nextConfig = {
      ...nextConfig,
      profiling: { ...nextConfig.profiling, enabled: true },
    };
  }
  return nextConfig;
}

function validateCapsJson(capsJson: string | undefined): boolean {
  if (capsJson === undefined) return true;
  try {
    if (isRecord(JSON.parse(capsJson))) return true;
  } catch {
    // Fall through to the shared diagnostic below.
  }
  console.log("Invalid JSON in --caps-json flag.");
  return false;
}

function validateAppiumMode(opts: TestCommandOptions, config: ProvConfig): boolean {
  const appiumUrl =
    opts.appiumUrl ?? process.env.SPANA_APPIUM_URL ?? config.execution?.appium?.serverUrl;
  const wantAutoStart = opts.appiumAutoStart ?? config.execution?.appium?.autoStart ?? false;
  if (!appiumUrl && !wantAutoStart) {
    console.log(
      "Appium mode requires a server URL. Set --appium-url, SPANA_APPIUM_URL env var, execution.appium.serverUrl in config, or use --appium-auto-start to spawn a local server.",
    );
    return false;
  }
  if (opts.device) {
    console.log(
      "Cannot use --device with appium mode. Use --caps or --caps-json to set device capabilities.",
    );
    return false;
  }
  return true;
}

function resolveExecutionMode(opts: TestCommandOptions, config: ProvConfig): string {
  return (
    opts.driver ?? (opts.appiumUrl ? "appium" : undefined) ?? config.execution?.mode ?? "local"
  );
}

function handleValidateConfigOnly(loadedConfigPath: string | undefined): {
  ok: false;
  success: boolean;
} {
  if (!loadedConfigPath) {
    console.log("No config file found to validate.");
    return { ok: false, success: false };
  }
  console.log(`✓ Config valid (${loadedConfigPath})`);
  return { ok: false, success: true };
}

async function loadExecutionConfig(
  opts: TestCommandOptions,
  workDir: string,
): Promise<{ ok: true; config: ProvConfig; configPath?: string } | { ok: false; success: false }> {
  try {
    installFlowApiResolver();
    const loaded = await loadConfig({
      ...ifDefined(opts.configPath, (defined) => ({ configPath: defined })),
      cwd: workDir,
      allowMissing: true,
    });
    return {
      ok: true,
      config: loaded.config,
      ...ifDefined(loaded.configPath, (defined) => ({ configPath: defined })),
    };
  } catch (error) {
    console.log(Predicate.isError(error) ? error.message : String(error));
    return { ok: false, success: false };
  }
}

export async function resolveExecutionContext(
  opts: TestCommandOptions,
): Promise<{ ok: true; context: ExecutionContext } | { ok: false; success: boolean }> {
  const workDir = opts.cwd ? resolve(opts.cwd) : process.cwd();
  const loaded = await loadExecutionConfig(opts, workDir);
  if (!loaded.ok) return loaded;

  if (opts.validateConfigOnly) {
    return handleValidateConfigOnly(loaded.configPath);
  }

  const configDir = dirname(loaded.configPath ?? resolve(workDir, "spana.config.ts"));
  const resolveFromConfig = (p: string) => resolve(configDir, p);
  applyArtifactOverrides(loaded.config, opts, resolveFromConfig);
  const config = withWorkerServers(applyWebAndCacheOverrides(loaded.config, opts), configDir);

  const executionMode = resolveExecutionMode(opts, config);
  if (!validateCapsJson(opts.capsJson)) {
    return { ok: false, success: false };
  }
  if (executionMode === "appium" && !validateAppiumMode(opts, config)) {
    return { ok: false, success: false };
  }

  return {
    ok: true,
    context: {
      config,
      ...ifDefined(loaded.configPath, (defined) => ({ configPath: defined })),
      configDir,
      executionMode,
      resolveFromConfig,
    },
  };
}

export function resolveEffectivePlatforms(
  cliPlatforms: Platform[],
  configPlatforms: Platform[] | undefined,
  projectPlatform?: Platform,
): Platform[] {
  if (cliPlatforms.length > 0) return [...cliPlatforms];
  if (projectPlatform) return [projectPlatform];
  if (configPlatforms && configPlatforms.length > 0) return [...configPlatforms];
  return ["web"];
}

export function resolveOptionsWithDefaultWorkers(
  opts: TestCommandOptions,
  config: ProvConfig,
  executionMode: string,
): TestCommandOptions {
  const basePlatforms = resolveEffectivePlatforms(opts.platforms, config.platforms);
  const projectPlatforms = optionalItems(config.projects).flatMap((p) =>
    p.platform ? [p.platform] : [],
  );
  const autoWorkers = resolveDefaultWorkers({
    cliWorkers: opts.workers,
    configWorkers: config.defaults?.workers,
    platforms: [...basePlatforms, ...projectPlatforms],
    executionMode,
    headless: config.execution?.web?.headless,
    watch: opts.watch,
    debugOnFailure: opts.debugOnFailure,
    device: opts.device,
    devices: opts.devices,
    listOnly: opts.listOnly,
    isWorkerProcess: Boolean(process.env.SPANA_WORKER_PROCESS),
  });
  const configWorkers = config.defaults?.workers;
  const resolvedWorkers = opts.workers ?? configWorkers ?? autoWorkers;
  const shouldSetWorkers =
    opts.workers === undefined &&
    resolvedWorkers !== undefined &&
    (resolvedWorkers > 1 || configWorkers === undefined) &&
    !opts.device;
  return shouldSetWorkers ? { ...opts, workers: resolvedWorkers } : opts;
}

export function resolveRawCliFlowPaths(
  opts: Pick<TestCommandOptions, "flowPaths" | "flowPath">,
): string[] {
  if (opts.flowPaths && opts.flowPaths.length > 0) return opts.flowPaths;
  return opts.flowPath ? [opts.flowPath] : [];
}

export function resolveReporterNames(
  cliReporter: string | undefined,
  configReporters: string[] | undefined,
): string {
  if (cliReporter?.trim()) return cliReporter;
  if (configReporters && configReporters.length > 0) return configReporters.join(",");
  return "console";
}

export function createResultRedactor(
  redactor: TextRedactor,
  redactSkipReason = false,
): <T extends TestResult>(r: T) => T {
  return <T extends TestResult>(r: T): T => {
    if (!r.error) {
      return redactSkipReason && r.skipReason
        ? { ...r, skipReason: redactor.redact(r.skipReason) }
        : r;
    }
    return {
      ...r,
      error: {
        ...r.error,
        message: redactor.redact(r.error.message),
        stack: r.error.stack ? redactor.redact(r.error.stack) : undefined,
        suggestion: r.error.suggestion ? redactor.redact(r.error.suggestion) : undefined,
      },
    };
  };
}

/** Scheduling claim of a queued unit of flow names, for the parent's shared queue. */
export function queueClaimOf(
  flows: FlowDefinition[],
  scheduling: SchedulingConfig | undefined,
  slots?: UnitClaim["slots"],
) {
  const byName = new Map<string, FlowDefinition[]>();
  for (const flow of flows) {
    const queue = byName.get(flow.name) ?? [];
    queue.push(flow);
    byName.set(flow.name, queue);
  }
  return (names: string[]) => {
    const matched: FlowDefinition[] = [];
    for (const name of names) {
      const flow = byName.get(name)?.shift();
      if (flow) matched.push(flow);
    }
    return unitClaim(matched, scheduling, slots);
  };
}

/** The worker processes this run asks for, or null when one process runs it. */
export function resolveProcessPool(opts: TestCommandOptions, config: ProvConfig) {
  const maxWorkersPerProcess = config.defaults?.maxWorkersPerProcess;
  const requestedProcesses = opts.processes ?? config.defaults?.processes;
  const requestedWorkers = opts.workers ?? config.defaults?.workers ?? requestedProcesses;
  const cliEntrypoint = resolveSpanaCliEntrypoint();
  if (
    !requestedWorkers ||
    !cliEntrypoint ||
    opts.shard ||
    opts.watch ||
    opts.validateConfigOnly ||
    opts.device ||
    process.env.SPANA_WORKER_PROCESS
  ) {
    return null;
  }
  const plan = planProcessPool(requestedWorkers, maxWorkersPerProcess, requestedProcesses);
  if (plan.processCount <= 1) return null;
  return { cliEntrypoint, maxWorkersPerProcess, requestedWorkers, plan };
}
