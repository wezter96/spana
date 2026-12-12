import { existsSync } from "node:fs";
import { formatError } from "../errors.js";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  discoverFlows,
  loadTestSource,
  loadStepFiles,
  discoverStepFiles,
  filterFlows,
  focusFlows,
  getFlowSkip,
  type ShardOptions,
} from "../core/runner.js";
import { createPromiseApp } from "../api/app.js";
import { createPromiseExpect } from "../api/expect.js";
import type { EngineConfig, TestResult } from "../core/engine.js";
import { orchestrate, type PlatformConfig } from "../core/orchestrator.js";
import {
  executeFlowSafely,
  missingResults,
  notifySafely,
  warnMissing,
} from "../core/result-invariant.js";
import type { ProvConfig } from "../schemas/config.js";
import type { Reporter } from "../report/types.js";
import type { Platform } from "../schemas/selector.js";
import type { RuntimeHandle, RuntimeResult } from "../runtime/types.js";
import { resolveCapabilities } from "../runtime/capabilities.js";
import { loadConfig } from "./config-loader.js";
import {
  buildWebRuntime,
  buildWebRuntimePool,
  buildElectronRuntime,
  buildElectrobunRuntime,
  buildLocalAndroidRuntime,
  buildLocalHarmonyRuntime,
  buildLocalIOSRuntime,
  createSharedWebWavePool,
  getWebDriverReuseKey,
  resolveWebEngine,
  isPlaywrightCoreAvailable,
  speculativelyPrelaunchWebBrowser,
  type PrelaunchedWebBrowser,
} from "../runtime/local.js";
import { resolveDriverAdapter } from "../drivers/adapter-registry.js";
import type { createCloudProviderHelper as CreateCloudProviderHelper } from "../cloud/provider.js";
import type { DeviceWorkerConfig } from "../core/parallel.js";
import { collectDiagnosticSections } from "../report/failure-diagnostics.js";
import {
  buildLastRunState,
  createLastRunStatePath,
  extractDurationHints,
  getGitChangedFiles,
  readDurationHintsFile,
  readLastRunState,
  selectChangedFlowPaths,
  writeDurationHintsFile,
  writeLastRunState,
} from "./iteration.js";
import { collectWatchRoots } from "./watch-mode.js";
import { selectShardFlows } from "./shard-plan.js";
import {
  createRemoteWorkUnitClaimer,
  planProcessPool,
  runMultiProcessPool,
  startSharedFlowQueueServer,
  writeWorkerProcessReport,
} from "../core/worker-pool.js";
import { buildOrderedWorkUnits } from "../core/parallel.js";
import { capWorkersAtFlows, resolveDefaultWorkers } from "./default-workers.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWebServers } from "../runtime/web-server.js";
import { filterFlowsForProject, resolveProjectExecutionPlan } from "../core/projects.js";
import { createWorkScheduler, ScheduleLocks, unitClaim } from "../core/scheduling.js";
import { createFinalizerScope } from "../core/finalizer-scope.js";
import { createWorkerHooks } from "../core/worker-hooks.js";

export interface TestCommandOptions {
  platforms: Platform[];
  tags?: string[];
  grep?: string;
  grepInvert?: string;
  passWithNoTests?: boolean;
  reporter?: string;
  configPath?: string;
  flowPath?: string;
  /** Multiple positional flow file/directory paths passed on CLI. */
  flowPaths?: string[];
  retries?: number;
  device?: string;
  driver?: "local" | "appium";
  appiumUrl?: string;
  appiumAutoStart?: boolean;
  capsPath?: string;
  capsJson?: string;
  noProviderReporting?: boolean;
  validateConfigOnly?: boolean;
  shard?: ShardOptions;
  /** Portable JSON timings file or directory of shard timing files for balanced `--shard` & longest-first scheduling. */
  timingsFile?: string;
  /** Write/merge observed per-flow durations into a portable JSON manifest after run completion. */
  writeTimingsFile?: string;
  bail?: number;
  debugOnFailure?: boolean;
  quiet?: boolean;
  parallel?: boolean;
  workers?: number;
  /** Number of isolated OS processes sharing a dynamic longest-first queue (`--processes M`). */
  processes?: number;
  /** Override web browser target (`chromium` | `firefox` | `webkit`). */
  browser?: "chromium" | "firefox" | "webkit";
  devices?: string[];
  verbose?: boolean;
  lastFailed?: boolean;
  changed?: boolean;
  /** Git base ref for pluggable CI test filters (e.g. `origin/main`). */
  changedSince?: string;
  /** Enforce deterministic replay cache without invoking LLM executors. */
  strictCache?: boolean;
  watch?: boolean;
  updateBaselines?: boolean;
  jsCoverage?: boolean;
  /** Record each flow's executed app sources into `.spana/impact-map.json` (implies jsCoverage). */
  recordImpact?: boolean;
  /** Run web browser in headed mode (overrides `execution.web.headless`). */
  headed?: boolean;
  /** Enable Playwright-style interactive `trace.json` + `trace-viewer.html` generation. */
  trace?: boolean;
  /** Enable built-in browser web-app performance profiling (`--profile`). */
  profile?: boolean;
  /** Named projects to run (expands transitive `dependencies`). */
  projects?: string[];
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
  results: import("../core/engine.js").TestResult[];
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

function emptyTestCommandResult(success: boolean, durationMs = 0): TestCommandResult {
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

function summarizeTestResults(
  results: import("../core/engine.js").TestResult[],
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

function validateOptions(opts: TestCommandOptions): string | null {
  const driver: string | undefined = opts.driver;
  if (driver && driver !== "local" && driver !== "appium") {
    return `Unknown --driver value "${driver}". Use "local" or "appium".`;
  }

  const browser: string | undefined = opts.browser;
  if (browser && browser !== "chromium" && browser !== "firefox" && browser !== "webkit") {
    return `Unknown --browser value "${browser}". Use "chromium", "firefox", or "webkit".`;
  }

  if (opts.processes !== undefined && (!Number.isInteger(opts.processes) || opts.processes < 1)) {
    return "Invalid --processes value. Use a positive integer.";
  }

  if (opts.shard) {
    const { current, total } = opts.shard;
    if (
      !Number.isInteger(current) ||
      !Number.isInteger(total) ||
      current < 1 ||
      total < 1 ||
      current > total
    ) {
      return "Invalid shard config. Use { current, total } with 1 <= current <= total.";
    }
  }

  if (opts.bail !== undefined && (!Number.isInteger(opts.bail) || opts.bail < 1)) {
    return "Invalid bail config. Use a positive integer.";
  }

  if (opts.parallel && opts.device) {
    return "Cannot use --parallel with --device. Remove --device to auto-discover all devices.";
  }

  if (opts.devices && opts.device) {
    return "Cannot use --devices with --device. Use --devices for multi-device selection.";
  }

  if (opts.device && opts.workers) {
    return "Cannot use --workers with --device. --device targets a single device.";
  }

  if (opts.watch && opts.validateConfigOnly) {
    return "Cannot use --watch with --validate-config.";
  }

  return null;
}

async function buildParallelPlatformConfigs(
  platforms: Platform[],
  opts: Pick<
    TestCommandOptions,
    "devices" | "platforms" | "workers" | "debugOnFailure" | "updateBaselines"
  >,
  config: ProvConfig,
  runtimes: RuntimeHandle[],
  resolveFromConfig: (p: string) => string,
  prelaunchedWeb?: PrelaunchedWebBrowser,
): Promise<PlatformConfig[]> {
  let allDevices: import("../device/discover.js").DiscoveredDevice[] = [];
  const needsMobileDiscovery =
    Boolean(opts.devices && opts.devices.length > 0) ||
    platforms.some((p) => p === "android" || p === "ios" || p === "harmonyos");
  if (needsMobileDiscovery) {
    const { discoverDevices, findDeviceById } = await import("../device/discover.js");
    if (opts.devices) {
      // Use explicitly specified devices
      for (const id of opts.devices) {
        const found = findDeviceById(id);
        if (found) {
          allDevices.push(found);
        } else {
          console.log(`Warning: Device "${id}" not found, skipping.`);
        }
      }
      // Infer platforms from selected devices if not explicitly set
      if (opts.platforms.length === 0) {
        const inferredPlatforms = [...new Set(allDevices.map((d) => d.platform))];
        platforms.length = 0;
        platforms.push(...inferredPlatforms);
      }
    } else {
      allDevices = discoverDevices(platforms);
    }
  }

  const maxWorkers = opts.workers ?? config.defaults?.workers;
  const platformConfigs: PlatformConfig[] = [];

  for (const platform of platforms) {
    let platformDevices = allDevices.filter((d) => d.platform === platform);

    // Cap to maxWorkers if set
    if (maxWorkers && platformDevices.length > maxWorkers) {
      platformDevices = platformDevices.slice(0, maxWorkers);
    }

    if (platform === "web") {
      const webWorkers = maxWorkers ?? 1;
      if (webWorkers > 1) {
        // Share ONE browser process with N isolated BrowserContexts
        const pooledResults = await buildWebRuntimePool(config, webWorkers, prelaunchedWeb);
        const primaryResult = pooledResults[0]!;
        runtimes.push(primaryResult.runtime);

        const additionalWorkers: DeviceWorkerConfig[] = [];
        for (let i = 1; i < pooledResults.length; i++) {
          const result = pooledResults[i]!;
          runtimes.push(result.runtime);
          additionalWorkers.push({
            id: `web-context-${i + 1}`,
            name: `Chromium #${i + 1}`,
            driver: result.runtime.driver,
            engineConfig: {
              ...result.engineConfig,
              debugOnFailure: opts.debugOnFailure,
              updateBaselines: opts.updateBaselines,
            },
          });
        }

        platformConfigs.push({
          platform,
          driver: primaryResult.runtime.driver,
          engineConfig: {
            ...primaryResult.engineConfig,
            debugOnFailure: opts.debugOnFailure,
            updateBaselines: opts.updateBaselines,
          },
          additionalWorkers: additionalWorkers.length > 0 ? additionalWorkers : undefined,
        });
      } else {
        // Single web runtime (existing behavior)
        const result = await buildWebRuntime(config, prelaunchedWeb);
        runtimes.push(result.runtime);
        platformConfigs.push({
          platform,
          driver: result.runtime.driver,
          engineConfig: {
            ...result.engineConfig,
            debugOnFailure: opts.debugOnFailure,
            updateBaselines: opts.updateBaselines,
          },
        });
      }
    } else if (platform === "electron") {
      const result = await buildElectronRuntime(config, resolveFromConfig);
      runtimes.push(result.runtime);
      platformConfigs.push({
        platform,
        driver: result.runtime.driver,
        engineConfig: {
          ...result.engineConfig,
          debugOnFailure: opts.debugOnFailure,
          updateBaselines: opts.updateBaselines,
        },
      });
    } else if (platform === "electrobun") {
      const result = await buildElectrobunRuntime(config, resolveFromConfig);
      runtimes.push(result.runtime);
      platformConfigs.push({
        platform,
        driver: result.runtime.driver,
        engineConfig: {
          ...result.engineConfig,
          debugOnFailure: opts.debugOnFailure,
          updateBaselines: opts.updateBaselines,
        },
      });
    } else if (platform === "android" || platform === "ios" || platform === "harmonyos") {
      // Auto-expand mobile worker pool when `--workers N` exceeds discovered devices:
      // - Linux iOS (`agent-sim`): check out additional phones via `agent-sim pool take`
      // - macOS iOS Simulator: clone & boot temporary simulators via `xcrun simctl clone`
      const poolCleanups: Array<() => void> = [];
      if (maxWorkers && maxWorkers > platformDevices.length && !opts.devices) {
        if (platform === "ios" && process.platform === "linux") {
          const { execFileSync } = await import("node:child_process");
          const needed = maxWorkers - platformDevices.length;
          for (let i = 0; i < needed; i++) {
            try {
              const taken = execFileSync("agent-sim", ["pool", "take"], {
                encoding: "utf8",
                timeout: 10_000,
                stdio: ["ignore", "pipe", "ignore"],
              }).trim();
              if (taken && !platformDevices.some((d) => d.id === taken)) {
                platformDevices.push({
                  platform: "ios",
                  id: taken,
                  name: `${taken} (agent-sim pool)`,
                  type: "simulator",
                  state: "Booted",
                });
                poolCleanups.push(() => {
                  try {
                    execFileSync("agent-sim", ["pool", "release", taken], {
                      stdio: "ignore",
                      timeout: 15_000,
                    });
                  } catch {
                    /* ignore release errors on teardown */
                  }
                });
              }
            } catch {
              break; // no more free pool phones available
            }
          }
        } else if (
          platform === "ios" &&
          process.platform === "darwin" &&
          platformDevices.length > 0
        ) {
          const baseSim = platformDevices.find((d) => d.type === "simulator");
          if (baseSim) {
            const { bootSimulator, cloneIOSSimulator, deleteIOSSimulator } =
              await import("../device/ios.js");
            const needed = maxWorkers - platformDevices.length;
            for (let i = 0; i < needed; i++) {
              try {
                const cloneName = `spana-worker-${process.pid}-${i + 1}`;
                const clonedUdid = cloneIOSSimulator(baseSim.id, cloneName);
                bootSimulator(clonedUdid);
                platformDevices.push({
                  platform: "ios",
                  id: clonedUdid,
                  name: cloneName,
                  type: "simulator",
                  state: "Booted",
                });
                poolCleanups.push(() => {
                  try {
                    deleteIOSSimulator(clonedUdid);
                  } catch {
                    /* ignore delete errors on teardown */
                  }
                });
              } catch {
                break;
              }
            }
          }
        }
      }

      if (platformDevices.length === 0) {
        console.log(`No ${platform} devices found. Skipping ${platform} platform.`);
        continue;
      }

      if (platformDevices.length === 1 && maxWorkers && maxWorkers > 1) {
        console.log(
          platform === "ios" && process.platform === "linux"
            ? `ℹ Only 1 agent-sim phone running — run \`agent-sim pool up ${maxWorkers}\` for ${maxWorkers}-way parallel iOS execution.`
            : `ℹ Only 1 ${platform} device found — boot/connect more devices for parallel execution.`,
        );
      }

      // Build runtimes for all worker devices in parallel
      const builders: Record<string, typeof buildLocalIOSRuntime> = {
        android: buildLocalAndroidRuntime,
        harmonyos: buildLocalHarmonyRuntime,
      };
      const builder = builders[platform] ?? buildLocalIOSRuntime;
      const settled = await Promise.all(
        platformDevices.map(async (device) => {
          try {
            const result = await builder(config, device, resolveFromConfig);
            return { device, result };
          } catch (err) {
            console.log(
              `Warning: Failed to set up ${platform} device ${device.name}: ${formatError(err)}`,
            );
            return { device, result: null };
          }
        }),
      );

      const ready = settled.filter(
        (
          entry,
        ): entry is {
          device: (typeof platformDevices)[number];
          result: NonNullable<typeof entry.result>;
        } => entry.result !== null,
      );
      if (ready.length === 0) {
        for (const fn of poolCleanups) fn();
        continue;
      }

      const primary = ready[0]!;
      const primaryRuntime =
        poolCleanups.length > 0
          ? {
              ...primary.result.runtime,
              cleanup: async () => {
                await primary.result.runtime.cleanup();
                for (const fn of poolCleanups) fn();
              },
            }
          : primary.result.runtime;
      runtimes.push(primaryRuntime);

      const additionalWorkers: DeviceWorkerConfig[] = [];
      for (const entry of ready.slice(1)) {
        runtimes.push(entry.result.runtime);
        additionalWorkers.push({
          id: entry.device.id,
          name: entry.device.name,
          driver: entry.result.runtime.driver,
          engineConfig: {
            ...entry.result.engineConfig,
            debugOnFailure: opts.debugOnFailure,
            updateBaselines: opts.updateBaselines,
          },
        });
      }

      platformConfigs.push({
        platform,
        driver: primaryRuntime.driver,
        engineConfig: {
          ...primary.result.engineConfig,
          debugOnFailure: opts.debugOnFailure,
          updateBaselines: opts.updateBaselines,
        },
        additionalWorkers: additionalWorkers.length > 0 ? additionalWorkers : undefined,
      });
    }
  }

  return platformConfigs;
}

async function buildSerialPlatformConfigs(
  platforms: Platform[],
  opts: Pick<TestCommandOptions, "capsPath" | "capsJson" | "debugOnFailure" | "updateBaselines">,
  config: ProvConfig,
  runtimes: RuntimeHandle[],
  executionMode: string,
  appiumUrl: string | undefined,
  appiumConfig: import("../schemas/config.js").AppiumExecutionConfig | undefined,
  cloudHelper: Awaited<ReturnType<typeof CreateCloudProviderHelper>> | undefined,
  targetDevice: import("../device/discover.js").DiscoveredDevice | null,
  resolveFromConfig: (p: string) => string,
  prelaunchedWeb?: PrelaunchedWebBrowser,
): Promise<PlatformConfig[]> {
  const platformConfigs: PlatformConfig[] = [];

  for (const platform of platforms) {
    if (executionMode === "appium" && (platform === "android" || platform === "ios")) {
      // Appium cloud mode — resolve capabilities per-platform so platformCapabilities applies
      const { buildAppiumAndroidRuntime, buildAppiumIOSRuntime } =
        await import("../runtime/appium.js");
      const builder = platform === "android" ? buildAppiumAndroidRuntime : buildAppiumIOSRuntime;
      const resolvedCaps = appiumConfig
        ? await resolveCapabilities(appiumConfig, {
            capsPath: opts.capsPath,
            capsJson: opts.capsJson,
            platform,
            launchOptions: config.launchOptions,
          })
        : {};
      const preparedCaps = await cloudHelper!.prepareCapabilities(
        platform,
        { ...resolvedCaps },
        platform === "android" ? config.apps?.android : config.apps?.ios,
      );
      const result = await builder(config, appiumUrl!, preparedCaps);
      runtimes.push(result.runtime);
      platformConfigs.push({
        platform,
        driver: result.runtime.driver,
        engineConfig: {
          ...result.engineConfig,
          debugOnFailure: opts.debugOnFailure,
          updateBaselines: opts.updateBaselines,
        },
      });
    } else if (platform === "web") {
      const result = await buildWebRuntime(config, prelaunchedWeb);
      runtimes.push(result.runtime);
      platformConfigs.push({
        platform,
        driver: result.runtime.driver,
        engineConfig: {
          ...result.engineConfig,
          debugOnFailure: opts.debugOnFailure,
          updateBaselines: opts.updateBaselines,
        },
      });
    } else if (platform === "android") {
      const result = await buildLocalAndroidRuntime(config, targetDevice, resolveFromConfig);
      if (!result) continue;
      runtimes.push(result.runtime);
      platformConfigs.push({
        platform,
        driver: result.runtime.driver,
        engineConfig: {
          ...result.engineConfig,
          debugOnFailure: opts.debugOnFailure,
          updateBaselines: opts.updateBaselines,
        },
      });
    } else if (platform === "ios") {
      const result = await buildLocalIOSRuntime(config, targetDevice, resolveFromConfig);
      if (!result) continue;
      runtimes.push(result.runtime);
      platformConfigs.push({
        platform,
        driver: result.runtime.driver,
        engineConfig: {
          ...result.engineConfig,
          debugOnFailure: opts.debugOnFailure,
          updateBaselines: opts.updateBaselines,
        },
      });
    } else if (platform === "harmonyos") {
      const result = await buildLocalHarmonyRuntime(config, targetDevice, resolveFromConfig);
      if (!result) continue;
      runtimes.push(result.runtime);
      platformConfigs.push({
        platform,
        driver: result.runtime.driver,
        engineConfig: {
          ...result.engineConfig,
          debugOnFailure: opts.debugOnFailure,
          updateBaselines: opts.updateBaselines,
        },
      });
    } else if (platform === "electron") {
      const result = await buildElectronRuntime(config, resolveFromConfig);
      runtimes.push(result.runtime);
      platformConfigs.push({
        platform,
        driver: result.runtime.driver,
        engineConfig: {
          ...result.engineConfig,
          debugOnFailure: opts.debugOnFailure,
          updateBaselines: opts.updateBaselines,
        },
      });
    } else if (platform === "electrobun") {
      const result = await buildElectrobunRuntime(config, resolveFromConfig);
      runtimes.push(result.runtime);
      platformConfigs.push({
        platform,
        driver: result.runtime.driver,
        engineConfig: {
          ...result.engineConfig,
          debugOnFailure: opts.debugOnFailure,
          updateBaselines: opts.updateBaselines,
        },
      });
    }
  }

  return platformConfigs;
}

const BUILTIN_REPORTERS = new Set([
  "console",
  "json",
  "junit",
  "html",
  "allure",
  "github",
  "time-sinks",
]);

/**
 * Load a custom reporter from a module path.
 * The module must have a default export that is either a Reporter object
 * or a factory function (options: { outputDir: string }) => Reporter.
 */
export async function loadCustomReporter(modulePath: string, configDir: string): Promise<Reporter> {
  const resolvedPath = modulePath.startsWith(".") ? resolve(configDir, modulePath) : modulePath;

  let mod: Record<string, unknown>;
  try {
    mod = await import(resolvedPath);
  } catch (err) {
    throw new Error(
      `Failed to load custom reporter from "${modulePath}" (resolved: ${resolvedPath}): ${formatError(err)}`,
      { cause: err },
    );
  }

  const exported: unknown = mod.default;
  if (!exported) {
    throw new Error(
      `Custom reporter "${modulePath}" has no default export. Export a Reporter object or a (options) => Reporter factory function.`,
    );
  }

  const isReporter = (value: unknown): value is Reporter =>
    typeof value === "object" &&
    value !== null &&
    "onRunComplete" in value &&
    typeof value.onRunComplete === "function";

  if (typeof exported === "function") {
    const created: unknown = exported({ outputDir: configDir });
    if (isReporter(created)) {
      return created;
    }
    throw new Error(
      `Custom reporter "${modulePath}" factory must return a Reporter object with onRunComplete().`,
    );
  }

  if (isReporter(exported)) {
    return exported;
  }

  throw new Error(
    `Custom reporter "${modulePath}" default export must be a Reporter object or factory function, got ${typeof exported}.`,
  );
}

async function setupReporters(
  reporterNames: string,
  config: ProvConfig,
  resolveFromConfig: (p: string) => string,
  appiumUrl: string | undefined,
  opts: Pick<TestCommandOptions, "quiet" | "cwd">,
  filterSummaries: string[] = [],
) {
  const { createRedactor, registerUrlSecrets } = await import("../report/redact.js");
  const redactor = createRedactor();
  if (appiumUrl) registerUrlSecrets(redactor, appiumUrl);

  const { createConsoleReporter } = await import("../report/console.js");
  const { createJsonReporter } = await import("../report/json.js");
  const { createJUnitReporter } = await import("../report/junit.js");
  const { createHtmlReporter } = await import("../report/html.js");
  const { createAllureReporter } = await import("../report/allure.js");
  const { createGitHubPrReporter } = await import("../report/github-pr.js");

  const resolvedOutputDir = config.artifacts?.outputDir ?? resolveFromConfig("./spana-output");
  const trimmedNames = reporterNames
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);

  const reporters: Reporter[] = await Promise.all(
    trimmedNames.map(async (trimmed): Promise<Reporter> => {
      // Support `json:<file>` (e.g. `--reporter json:reports/out.json`) and `junit:<file>`
      const colonIdx = trimmed.indexOf(":");
      const reporterKind = colonIdx > 0 ? trimmed.slice(0, colonIdx) : trimmed;
      const reporterTarget = colonIdx > 0 ? trimmed.slice(colonIdx + 1) : undefined;

      if (BUILTIN_REPORTERS.has(reporterKind)) {
        const workDir = opts.cwd ? resolve(opts.cwd) : process.cwd();
        switch (reporterKind) {
          case "json":
            return createJsonReporter(
              reporterTarget ? resolve(workDir, reporterTarget) : undefined,
            );
          case "junit":
            return createJUnitReporter(
              reporterTarget ? resolve(workDir, reporterTarget) : resolvedOutputDir,
            );
          case "html":
            return createHtmlReporter(
              reporterTarget ? resolve(workDir, reporterTarget) : resolvedOutputDir,
            );
          case "allure":
            return createAllureReporter();
          case "time-sinks": {
            // `time-sinks[:<file>]` (0.30.1): only the time-sink report, in its own JSON file.
            const { createTimeSinksReporter } = await import("../report/time-sinks.js");
            return createTimeSinksReporter(
              reporterTarget
                ? resolve(workDir, reporterTarget)
                : resolve(resolvedOutputDir, "time-sinks.json"),
            );
          }
          case "github":
            return createGitHubPrReporter({ outputDir: resolvedOutputDir, filterSummaries });
          default: {
            let effectiveWebEngine: ReturnType<typeof resolveWebEngine> | "obscura" =
              resolveWebEngine(config);
            if (!config.execution?.web?.engine && config.projects?.length) {
              const firstProjEngine = config.projects.find((p) => p.use?.engine)?.use?.engine;
              if (firstProjEngine) {
                effectiveWebEngine = resolveWebEngine({
                  ...config,
                  execution: {
                    ...config.execution,
                    web: { ...config.execution?.web, engine: firstProjEngine },
                  },
                });
              }
            }
            if (
              effectiveWebEngine === "cdp" &&
              !config.execution?.web?.engine &&
              !config.projects?.some((p) => p.use?.engine) &&
              isPlaywrightCoreAvailable() &&
              !opts.quiet
            ) {
              process.stderr.write(
                'spana: web flows run on Direct CDP (the default since 0.22, also with playwright-core installed). Set execution.web.engine: "playwright" for the Playwright engine.\n',
              );
            }
            const rawEngine =
              config.execution?.web?.engine ??
              config.projects?.find((p) => p.use?.engine)?.use?.engine;
            if (rawEngine === "obscura") effectiveWebEngine = "obscura";
            return createConsoleReporter({ quiet: opts.quiet, webEngine: effectiveWebEngine });
          }
        }
      }

      const configDir = resolve(resolveFromConfig("."));
      try {
        return await loadCustomReporter(trimmed, configDir);
      } catch (err) {
        console.log(err instanceof Error ? err.message : String(err));
        throw err;
      }
    }),
  );

  return { redactor, reporters };
}

interface ExecutionContext {
  config: ProvConfig;
  configPath?: string;
  configDir: string;
  executionMode: string;
  resolveFromConfig: (p: string) => string;
}

async function resolveExecutionContext(
  opts: TestCommandOptions,
): Promise<{ ok: true; context: ExecutionContext } | { ok: false; success: boolean }> {
  const workDir = opts.cwd ? resolve(opts.cwd) : process.cwd();
  let config: ProvConfig = {};
  let loadedConfigPath: string | undefined;
  try {
    const loaded = await loadConfig({
      configPath: opts.configPath,
      cwd: workDir,
      allowMissing: true,
    });
    config = loaded.config;
    loadedConfigPath = loaded.configPath;
  } catch (error) {
    console.log(error instanceof Error ? error.message : String(error));
    return { ok: false, success: false };
  }
  const configDir = dirname(loadedConfigPath ?? resolve(workDir, "spana.config.ts"));

  if (opts.validateConfigOnly) {
    if (!loadedConfigPath) {
      console.log("No config file found to validate.");
      return { ok: false, success: false };
    }
    console.log(`✓ Config valid (${loadedConfigPath})`);
    return { ok: false, success: true };
  }

  // Resolve paths relative to config file location
  const resolveFromConfig = (p: string) => resolve(configDir, p);
  if (process.env.SPANA_OUTPUT_DIR) {
    config.artifacts = { ...config.artifacts, outputDir: process.env.SPANA_OUTPUT_DIR };
  } else if (config.artifacts?.outputDir) {
    config.artifacts.outputDir = resolveFromConfig(config.artifacts.outputDir);
  }
  if (opts.jsCoverage) config.artifacts = { ...config.artifacts, jsCoverage: true };
  const cassette = config.execution?.web?.networkCassette;
  if (cassette?.dir) cassette.dir = resolveFromConfig(cassette.dir);
  if (opts.recordImpact) {
    config.artifacts = { ...config.artifacts, jsCoverage: true, recordImpact: true };
  }
  if (opts.trace) config.artifacts = { ...config.artifacts, trace: true };

  // CLI --browser / --headed override and per-process warm daemon isolation scope
  if (opts.browser || opts.headed || process.env.SPANA_WARM_SCOPE) {
    config.execution = {
      ...config.execution,
      web: {
        ...config.execution?.web,
        ...(opts.browser ? { browser: opts.browser } : {}),
        ...(opts.headed ? { headless: false } : {}),
        ...(process.env.SPANA_WARM_SCOPE ? { warmBrowserScope: process.env.SPANA_WARM_SCOPE } : {}),
      },
    };
  }
  if (opts.strictCache) {
    config.replayCache = { ...config.replayCache, mode: "strict" };
  }

  // Determine execution mode: CLI --driver flag overrides config
  const executionMode =
    opts.driver ?? (opts.appiumUrl ? "appium" : undefined) ?? config.execution?.mode ?? "local";

  // Validate --caps-json early
  if (opts.capsJson) {
    try {
      JSON.parse(opts.capsJson);
    } catch {
      console.log("Invalid JSON in --caps-json flag.");
      return { ok: false, success: false };
    }
  }

  // Validate appium mode requirements
  if (executionMode === "appium") {
    const appiumUrl =
      opts.appiumUrl ?? process.env.SPANA_APPIUM_URL ?? config.execution?.appium?.serverUrl;
    const wantAutoStart = opts.appiumAutoStart ?? config.execution?.appium?.autoStart ?? false;
    if (!appiumUrl && !wantAutoStart) {
      console.log(
        "Appium mode requires a server URL. Set --appium-url, SPANA_APPIUM_URL env var, execution.appium.serverUrl in config, or use --appium-auto-start to spawn a local server.",
      );
      return { ok: false, success: false };
    }
    // Validate --device conflicts with appium mode
    if (opts.device) {
      console.log(
        "Cannot use --device with appium mode. Use --caps or --caps-json to set device capabilities.",
      );
      return { ok: false, success: false };
    }
  }

  if (opts.profile) {
    config = {
      ...config,
      profiling: {
        ...config.profiling,
        enabled: true,
      },
    };
  }

  return {
    ok: true,
    context: { config, configPath: loadedConfigPath, configDir, executionMode, resolveFromConfig },
  };
}

async function finalizeWebPerfProfile(
  results: Array<import("../report/types.js").FlowResult>,
  config: ProvConfig,
  outputDir: string,
): Promise<{ budgetFailed: boolean }> {
  if (!config.profiling?.enabled && !config.execution?.web?.profiling) {
    return { budgetFailed: false };
  }
  const snapshots = results
    .map((r) => r.webPerf)
    .filter((s): s is NonNullable<import("../report/types.js").FlowResult["webPerf"]> =>
      Boolean(s),
    );
  if (snapshots.length === 0) return { budgetFailed: false };

  const { analyzeWebPerfSnapshots, formatWebPerfConsoleSummary } =
    await import("../diagnostics/web-perf.js");
  const { mkdir, writeFile } = await import("node:fs/promises");

  const report = analyzeWebPerfSnapshots(snapshots, config.profiling?.budgets);
  const reportPath = config.profiling?.outputPath
    ? resolve(config.profiling.outputPath)
    : resolve(outputDir, "perf-report.json");
  await mkdir(dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8");
  console.log(formatWebPerfConsoleSummary(report, reportPath));
  return { budgetFailed: Boolean(config.profiling?.failOnBudget && !report.totals.passed) };
}

async function resolveTargetDevice(
  deviceId: string,
  platforms: Platform[],
  cliPlatforms: Platform[],
): Promise<
  | { ok: true; device: import("../device/discover.js").DiscoveredDevice; platforms: Platform[] }
  | { ok: false; success: boolean }
> {
  const { findDeviceById } = await import("../device/discover.js");
  const targetDevice = findDeviceById(deviceId);
  if (!targetDevice) {
    const { discoverDevices } = await import("../device/discover.js");
    const available = discoverDevices(["web", "android", "ios"]);
    console.log(`Device "${deviceId}" not found. Available devices:`);
    for (const d of available) {
      console.log(`  ${d.id.padEnd(30)} ${d.platform.padEnd(8)} ${d.type}`);
    }
    return { ok: false, success: false };
  }
  // If --platform wasn't explicitly passed on CLI, infer from device
  const updatedPlatforms = cliPlatforms.length === 0 ? [targetDevice.platform] : [...platforms];
  // Validate platform match
  if (!updatedPlatforms.includes(targetDevice.platform)) {
    console.log(
      `Device "${deviceId}" is ${targetDevice.platform}, but --platform ${updatedPlatforms.join(",")} was specified.`,
    );
    return { ok: false, success: false };
  }
  return { ok: true, device: targetDevice, platforms: updatedPlatforms };
}

interface LoadedFlowSource {
  sourcePath: string;
  flow: import("../api/flow.js").FlowDefinition;
}

interface FlowDiscoveryInput {
  flowDir: string;
  flowDirs?: string[];
  cwd?: string;
  configPath?: string;
  tags?: string[];
  grep?: string;
  grepInvert?: string;
  passWithNoTests?: boolean;
  platforms: Platform[];
  shard?: ShardOptions;
  timingsFile?: string;
  lastFailed?: boolean;
  changed?: boolean;
  changedSince?: string;
  filters?: import("../core/filters.js").TestFilter[];
  outputDir: string;
}

interface FlowDiscoverySuccess {
  ok: true;
  selectedLoadedFlows: LoadedFlowSource[];
  selectedFlows: import("../api/flow.js").FlowDefinition[];
  watchRoots: string[];
  filterSummaries: string[];
}

interface FlowDiscoveryEarlyExit {
  ok: false;
  success: boolean;
  watchRoots: string[];
}

async function discoverAndFilterFlows(
  input: FlowDiscoveryInput,
): Promise<FlowDiscoverySuccess | FlowDiscoveryEarlyExit> {
  const searchTargets =
    input.flowDirs && input.flowDirs.length > 0 ? input.flowDirs : [input.flowDir];
  const watchRootSet = new Set<string>();
  for (const target of searchTargets) {
    for (const root of collectWatchRoots(target, input.configPath)) {
      watchRootSet.add(root);
    }
  }
  const watchRoots = [...watchRootSet];

  const discoveredByTarget = await Promise.all(
    searchTargets.map((target) => discoverFlows(target)),
  );
  const discoveredSet = new Set<string>();
  for (const paths of discoveredByTarget) {
    for (const p of paths) {
      discoveredSet.add(p);
    }
  }
  let flowPaths = [...discoveredSet];

  if (flowPaths.length === 0) {
    console.log("No flow files found.");
    return { ok: false, success: true, watchRoots };
  }

  // Load step definition files before compiling .feature files
  let stepPaths: string[] = [];
  const hasFeatureFiles = flowPaths.some((p) => p.endsWith(".feature"));
  if (hasFeatureFiles) {
    const { stat: statPath } = await import("node:fs/promises");
    const { dirname: dirnameDyn } = await import("node:path");
    const stepLists = await Promise.all(
      searchTargets.map(async (target) => {
        const flowDirStats = await statPath(target).catch(() => null);
        const stepSearchDir = flowDirStats?.isDirectory() ? target : dirnameDyn(target);
        return discoverStepFiles(stepSearchDir);
      }),
    );
    const stepSet = new Set<string>();
    for (const list of stepLists) {
      for (const sp of list) {
        stepSet.add(sp);
      }
    }
    stepPaths = [...stepSet];
  }

  // Handle --changed flag
  if (input.changed) {
    let changedFiles: string[];
    try {
      changedFiles = getGitChangedFiles(input.cwd ?? process.cwd());
    } catch (error) {
      console.log(error instanceof Error ? error.message : String(error));
      return { ok: false, success: false, watchRoots };
    }

    const selection = selectChangedFlowPaths({
      flowPaths,
      changedFiles,
      stepPaths,
      configPath: input.configPath,
    });

    if (selection.mode === "none") {
      console.log(selection.reason);
      return { ok: false, success: true, watchRoots };
    }

    if (selection.mode === "targeted") {
      flowPaths = selection.flowPaths;
      console.log(selection.reason);
    } else {
      console.log(selection.reason);
    }
  }

  if (flowPaths.length === 0) {
    console.log("No flow files found.");
    return { ok: false, success: true, watchRoots };
  }

  if (flowPaths.some((path) => path.endsWith(".feature")) && stepPaths.length > 0) {
    await loadStepFiles(stepPaths);
  }

  // Load and filter flows concurrently (preserving deterministic discovery order)
  const loadedFlows: LoadedFlowSource[] = [];
  const IMPORT_CONCURRENCY = 16;
  for (let i = 0; i < flowPaths.length; i += IMPORT_CONCURRENCY) {
    const batch = flowPaths.slice(i, i + IMPORT_CONCURRENCY);
    const batchLoaded = await Promise.all(
      batch.map(async (sourcePath) => ({
        sourcePath,
        flows: await loadTestSource(sourcePath),
      })),
    );
    for (const { sourcePath, flows } of batchLoaded) {
      for (const flow of flows) {
        loadedFlows.push({ sourcePath, flow });
      }
    }
  }

  const filteredFlows = filterFlows(
    loadedFlows.map((l) => l.flow),
    {
      tags: input.tags,
      grep: input.grep,
      grepInvert: input.grepInvert,
      platforms: input.platforms,
    },
  );
  const allowedFlows = new Set(focusFlows(filteredFlows));
  let filteredLoadedFlows = loadedFlows.filter((l) => allowedFlows.has(l.flow));
  let filterSummaries: string[] = [];

  // Handle --changed-since <ref> with pluggable CI filters (fail-open)
  if (input.changedSince && !input.filters?.length) {
    console.log(
      `Warning: --changed-since ${input.changedSince} has no effect because spana.config.ts has no \`filters\` — running all flows. Add e.g. \`filters: [pathRuleFilter({ rules: [...] })]\`. See https://spana.antonwester.se/guides/ci-integration/`,
    );
  }
  if (
    input.changedSince &&
    input.filters &&
    input.filters.length > 0 &&
    filteredLoadedFlows.length > 0
  ) {
    const { applyTestFilters, buildFilterCandidates, collectGitChanges, formatFilterSummary } =
      await import("../core/filters.js");
    try {
      const cwd = input.cwd ?? process.cwd();
      const changes = collectGitChanges(input.changedSince, cwd);
      const candidates = buildFilterCandidates(filteredLoadedFlows, cwd);
      const result = await applyTestFilters(filteredLoadedFlows, candidates, input.filters, {
        cwd,
        changes,
        configPath: input.configPath,
        platforms: input.platforms,
      });
      filterSummaries = formatFilterSummary(result.reports);
      for (const line of filterSummaries) {
        console.log(line);
      }
      filteredLoadedFlows = result.kept;
      if (filteredLoadedFlows.length === 0) {
        console.log("All flows were filtered out by --changed-since filters.");
        return { ok: false, success: true, watchRoots };
      }
    } catch (err) {
      console.log(
        `Warning: --changed-since ${input.changedSince} failed (${err instanceof Error ? err.message : String(err)}) — failing open and running all flows.`,
      );
    }
  }

  // Handle --last-failed flag
  if (input.lastFailed) {
    const lastRunStatePath = createLastRunStatePath(input.outputDir);
    const state = await readLastRunState(lastRunStatePath);

    if (!state) {
      console.log(
        "No previous Spana run state found. Run `spana test` once before using --last-failed.",
      );
      return { ok: false, success: true, watchRoots };
    }

    if (state.failedFlowNames.length === 0) {
      console.log("No failed flows were recorded in the last Spana run.");
      return { ok: false, success: true, watchRoots };
    }

    const failedFlowNames = new Set(state.failedFlowNames);
    filteredLoadedFlows = filteredLoadedFlows.filter((l) => failedFlowNames.has(l.flow.name));

    if (filteredLoadedFlows.length === 0) {
      console.log("No last-failed flows match the current filters.");
      return { ok: false, success: true, watchRoots };
    }

    console.log(`Rerunning ${filteredLoadedFlows.length} flow(s) from the last failed run.`);
  }

  const shardSelection = input.shard
    ? await selectShardFlows(filteredLoadedFlows, input.shard, {
        getName: (entry) => entry.flow.name,
        timingsFile: input.timingsFile,
      })
    : undefined;
  const selectedLoadedFlows = shardSelection?.selected ?? filteredLoadedFlows;
  const selectedFlows = selectedLoadedFlows.map((l) => l.flow);

  if (filteredLoadedFlows.length === 0) {
    console.log("No flows match the given filters.");
    return { ok: false, success: Boolean(input.passWithNoTests), watchRoots };
  }

  if (selectedFlows.length === 0) {
    console.log(`No flows assigned to shard ${input.shard!.current}/${input.shard!.total}.`);
    return { ok: false, success: true, watchRoots };
  }

  if (input.shard) {
    console.log(
      `Running shard ${input.shard.current}/${input.shard.total} (${selectedFlows.length}/${filteredLoadedFlows.length} flow(s), shard plan ${shardSelection!.planId}${shardSelection!.hintsSource === "timings-file" ? " from timings file" : ""})...` +
        "\nEvery shard of this run must print the same shard plan id; if they differ, flows were skipped or run twice.",
    );
  }

  return { ok: true, selectedLoadedFlows, selectedFlows, watchRoots, filterSummaries };
}

function createResultHandler(
  reporters: Reporter[],
  redactResult: <T extends import("../core/engine.js").TestResult>(r: T) => T,
  redactor: { redact: (s: string) => string },
  opts: { verbose?: boolean },
): (r: import("../core/engine.js").TestResult) => void {
  return (r) => {
    const redacted = redactResult(r);
    for (const reporter of reporters) {
      notifySafely("a reporter", () => reportOne(reporter, redacted));
    }
  };
  function reportOne(reporter: Reporter, redacted: import("../core/engine.js").TestResult): void {
    {
      if (redacted.status === "passed") {
        reporter.onFlowPass?.(redacted);
      } else if (redacted.status === "skipped") {
        reporter.onFlowSkip?.(redacted);
      } else if (redacted.status === "failed") {
        reporter.onFlowFail?.(redacted);
        if (opts.verbose && redacted.error) {
          console.log(
            `\n[verbose] Failure details for "${redacted.name}" on ${redacted.platform}:`,
          );
          console.log(`  Category: ${redacted.error.category}`);
          console.log(`  Message: ${redacted.error.message}`);
          if (redacted.error.suggestion) {
            console.log(`  Suggestion: ${redacted.error.suggestion}`);
          }
          for (const section of collectDiagnosticSections(redacted.attachments, {
            verbose: true,
          })) {
            console.log(`  ${section.title}: ${redactor.redact(section.path)}`);
            console.log(
              section.body
                .split("\n")
                .map((line) => `    ${redactor.redact(line)}`)
                .join("\n"),
            );
          }
          if (redacted.error.stack) {
            console.log(
              `  Stack:\n${redacted.error.stack
                .split("\n")
                .map((l: string) => `    ${l}`)
                .join("\n")}`,
            );
          }
        }
      }
    }
  }
}

async function reportToCloudProvider(
  runtimes: RuntimeHandle[],
  appiumUrl: string,
  result: { failed: number },
  platforms: Platform[],
): Promise<void> {
  const { detectProvider } = await import("../cloud/provider.js");
  await Promise.all(
    runtimes.map(async (rt) => {
      if (rt.metadata.mode === "appium" && rt.metadata.provider) {
        const provider = detectProvider(appiumUrl);
        if (provider) {
          try {
            const meta: Record<string, string> = {};
            provider.extractMeta(rt.metadata.sessionId!, rt.metadata.sessionCaps ?? {}, meta);
            await provider.reportResult(appiumUrl, meta, {
              passed: result.failed === 0,
              name: `spana ${platforms.join(",")}`,
            });
          } catch (e) {
            console.log(`Warning: Failed to report to ${rt.metadata.provider}: ${formatError(e)}`);
          }
        }
      }
    }),
  );
}

interface RunTestCommandOnceResult {
  success: boolean;
  watchRoots: string[];
  summary: TestCommandResult;
}

/**
 * A worker process's claimer on the parent's shared queue (`SPANA_QUEUE_URL`): maps the claimed
 * names back to this process's flows and hands the finished unit back with the next claim, so
 * the parent releases its locks.
 */
function createQueuedFlowClaimer(
  queueUrl: string,
  flows: import("../api/flow.js").FlowDefinition[],
) {
  type Flow = import("../api/flow.js").FlowDefinition;
  const flowByName = new Map<string, Flow[]>();
  for (const f of flows) {
    const list = flowByName.get(f.name) ?? [];
    list.push(f);
    flowByName.set(f.name, list);
  }
  const remote = createRemoteWorkUnitClaimer(queueUrl);
  const namesOf = new WeakMap<Flow[], string[]>();
  return {
    claim: async (finished?: Flow[]): Promise<Flow[] | null> => {
      let done = finished ? namesOf.get(finished) : undefined;
      while (true) {
        const names = await remote(done);
        if (!names) return null;
        const unit: Flow[] = [];
        for (const name of names) {
          const bucket = flowByName.get(name);
          if (bucket && bucket.length > 0) unit.push(bucket.shift()!);
        }
        if (unit.length > 0) {
          namesOf.set(unit, names);
          return unit;
        }
        // Not one of ours: give it straight back with the next claim.
        done = names;
      }
    },
    release: async (unit: Flow[]) => {
      const names = namesOf.get(unit);
      if (names) await remote.release(names);
    },
  };
}

/** Scheduling claim of a queued unit of flow names, for the parent's shared queue. */
function queueClaimOf(
  flows: import("../api/flow.js").FlowDefinition[],
  scheduling: import("../core/scheduling.js").SchedulingConfig | undefined,
  slots?: import("../core/scheduling.js").UnitClaim["slots"],
) {
  const byName = new Map(flows.map((f) => [f.name, f]));
  return (names: string[]) =>
    unitClaim(
      names.flatMap((n) => (byName.has(n) ? [byName.get(n)!] : [])),
      scheduling,
      slots,
    );
}

async function runTestCommandOnce(opts: TestCommandOptions): Promise<RunTestCommandOnceResult> {
  // app.snapshot state lives for one run; watch mode keeps the process between runs.
  const { stateSnapshots } = await import("../api/state-snapshot.js");
  stateSnapshots.clear();
  const runStartedAt = Date.now();
  const validationError = validateOptions(opts);
  if (validationError) {
    console.log(validationError);
    return {
      success: false,
      watchRoots: [],
      summary: emptyTestCommandResult(false, Date.now() - runStartedAt),
    };
  }

  // 1. Load config and resolve execution context
  const ctxResult = await resolveExecutionContext(opts);
  if (!ctxResult.ok) {
    return {
      success: ctxResult.success,
      watchRoots: [],
      summary: emptyTestCommandResult(ctxResult.success, Date.now() - runStartedAt),
    };
  }
  const { config, configPath, configDir, executionMode, resolveFromConfig } = ctxResult.context;

  // One worker count drives every runner path (no projects, projects, worker processes,
  // `--shard`): `--workers`, else `defaults.workers`, else, for a headless local web-only run,
  // half the cores. It is resolved into `opts.workers` here so the in-process pool, which only
  // looked at `--workers`, no longer runs `defaults.workers: 4` one flow at a time.
  {
    const basePlatforms: Platform[] =
      opts.platforms.length > 0
        ? opts.platforms
        : config.platforms && config.platforms.length > 0
          ? config.platforms
          : ["web"];
    const autoWorkers = resolveDefaultWorkers({
      cliWorkers: opts.workers,
      configWorkers: config.defaults?.workers,
      platforms: [
        ...basePlatforms,
        ...(config.projects ?? []).flatMap((p) => (p.platform ? [p.platform] : [])),
      ],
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
    // `defaults.workers: 1` keeps the serial path, and `--device <id>` keeps its one device.
    if (
      opts.workers === undefined &&
      resolvedWorkers !== undefined &&
      (resolvedWorkers > 1 || configWorkers === undefined) &&
      !opts.device
    ) {
      opts = { ...opts, workers: resolvedWorkers };
    }
  }

  // Named projects DAG execution (`config.projects` or `--project <name>`)
  if (config.projects && config.projects.length > 0 && !opts.listOnly) {
    let plan;
    try {
      plan = resolveProjectExecutionPlan(config.projects, opts.projects);
    } catch (error) {
      console.log(error instanceof Error ? error.message : String(error));
      return {
        success: false,
        watchRoots: [],
        summary: emptyTestCommandResult(false, Date.now() - runStartedAt),
      };
    }

    const webServers = process.env.SPANA_WORKER_PROCESS
      ? { stopAll: async () => {} }
      : await startWebServers(config.webServer, { cwd: configDir });
    const projReporterNames = opts.reporter?.trim()
      ? opts.reporter
      : config.reporters && config.reporters.length > 0
        ? config.reporters.join(",")
        : "console";
    const { redactor: projRedactor, reporters: projReporters } = await setupReporters(
      projReporterNames,
      config,
      resolveFromConfig,
      opts.appiumUrl,
      opts,
    );
    const allProjectResults: import("../core/engine.js").TestResult[] = [];
    const allProjectPlatforms = new Set<Platform>();
    const projectsStart = Date.now();
    let allPassed = true;
    const cliEntry = resolveSpanaCliEntrypoint();
    const rawCliFlowPaths =
      opts.flowPaths && opts.flowPaths.length > 0
        ? opts.flowPaths
        : opts.flowPath
          ? [opts.flowPath]
          : [];
    const requestedProjectSet = new Set(opts.projects ?? []);
    const dependencyProjectNames = new Set<string>();
    for (const wave of plan.waves) {
      for (const proj of wave) {
        for (const dep of proj.dependencies ?? []) {
          dependencyProjectNames.add(dep);
        }
      }
    }
    const teardownProjectNames = new Set(plan.teardowns.map((t) => t.name));
    const isDependencyOrTeardownProject = (project: import("../core/projects.js").ProjectConfig) =>
      teardownProjectNames.has(project.name) ||
      (dependencyProjectNames.has(project.name) &&
        !(requestedProjectSet.size > 0 && requestedProjectSet.has(project.name)));
    // Each project's flows are discovered once: the `--shard` plan below and the run share them.
    const projectDiscoveries = new Map<
      string,
      Promise<
        | { ok: false; success: boolean }
        | { ok: true; matched: import("../api/flow.js").FlowDefinition[] }
      >
    >();
    const discoverProjectFlows = (
      project: import("../core/projects.js").ProjectConfig,
      projFlowDirs: string[],
      projPlatforms: Platform[],
    ) => {
      const cached = projectDiscoveries.get(project.name);
      if (cached) return cached;
      const isDependencyOrTeardown = isDependencyOrTeardownProject(project);
      const pending = (async () => {
        const discovered = await discoverAndFilterFlows({
          flowDir: projFlowDirs[0]!,
          flowDirs: projFlowDirs,
          cwd: opts.cwd ? resolve(opts.cwd) : process.cwd(),
          configPath,
          tags: isDependencyOrTeardown ? project.tags : (opts.tags ?? project.tags),
          grep: isDependencyOrTeardown ? project.grep : (opts.grep ?? project.grep),
          grepInvert: isDependencyOrTeardown ? undefined : opts.grepInvert,
          passWithNoTests: opts.passWithNoTests ?? true,
          platforms: projPlatforms,
          outputDir: config.artifacts?.outputDir ?? resolveFromConfig("./spana-output"),
        });
        if (!discovered.ok) return { ok: false as const, success: discovered.success };
        return {
          ok: true as const,
          matched: filterFlowsForProject(discovered.selectedFlows, project),
        };
      })();
      projectDiscoveries.set(project.name, pending);
      return pending;
    };
    const projectFlowDirs = (project: import("../core/projects.js").ProjectConfig) => {
      const cliWorkDir = opts.cwd ? resolve(opts.cwd) : process.cwd();
      return !isDependencyOrTeardownProject(project) && rawCliFlowPaths.length > 0
        ? rawCliFlowPaths.map((p) => resolve(cliWorkDir, p))
        : [resolveFromConfig(project.flowDir ?? config.flowDir ?? "./flows")];
    };
    const projectPlatforms = (project: import("../core/projects.js").ProjectConfig): Platform[] =>
      opts.platforms.length > 0
        ? opts.platforms
        : project.platform
          ? [project.platform]
          : config.platforms && config.platforms.length > 0
            ? config.platforms
            : ["web"];

    // `--shard i/N` partitions the flows of every selected project together, each flow on exactly
    // one shard (it used to be ignored here, so every shard ran every flow). Setup projects the
    // selected ones depend on, and teardown projects, run in full on every shard that has flows.
    let shardFlowSet: Set<import("../api/flow.js").FlowDefinition> | undefined;
    if (opts.shard && opts.shard.total > 1) {
      const shardProjects = plan.waves
        .flat()
        .filter((project) => !isDependencyOrTeardownProject(project));
      const shardDiscoveries = await Promise.all(
        shardProjects.map((project) =>
          discoverProjectFlows(project, projectFlowDirs(project), projectPlatforms(project)),
        ),
      );
      const shardItems: import("../api/flow.js").FlowDefinition[] = [];
      for (const discovered of shardDiscoveries) {
        if (discovered.ok) shardItems.push(...discovered.matched);
      }
      const resolvedShardTimings = opts.timingsFile
        ? resolve(opts.cwd ? resolve(opts.cwd) : process.cwd(), opts.timingsFile)
        : undefined;
      const selection = await selectShardFlows(shardItems, opts.shard, {
        getName: (f) => f.name,
        timingsFile: resolvedShardTimings,
      });
      shardFlowSet = new Set(selection.selected);
      console.log(
        `Running shard ${opts.shard.current}/${opts.shard.total} (${selection.selected.length}/${shardItems.length} flow(s) across projects, shard plan ${selection.planId}${selection.hintsSource === "timings-file" ? " from timings file" : ""})...` +
          "\nEvery shard of this run must print the same shard plan id; if they differ, flows were skipped or run twice.",
      );
      if (selection.selected.length === 0) {
        console.log(`No flows assigned to shard ${opts.shard.current}/${opts.shard.total}.`);
        await webServers.stopAll();
        return {
          success: true,
          watchRoots: [],
          summary: emptyTestCommandResult(true, Date.now() - runStartedAt),
        };
      }
    }
    const applyProjectShard = (
      project: import("../core/projects.js").ProjectConfig,
      matched: import("../api/flow.js").FlowDefinition[],
    ) =>
      shardFlowSet && !isDependencyOrTeardownProject(project)
        ? matched.filter((f) => shardFlowSet.has(f))
        : matched;
    try {
      const executeProject = async (
        project: import("../core/projects.js").ProjectConfig,
        allocatedWorkers?: number,
        /** The wave's shared locks when other projects run at the same time. */
        scheduleLocks?: ScheduleLocks,
      ) => {
        // Setup dependency projects and teardown projects must NOT be filtered out by
        // CLI --tag, --grep, --grep-invert, or positional flow file filters unless the
        // user explicitly targeted only that project via `--project <dep>`.
        const isDependencyOrTeardown =
          teardownProjectNames.has(project.name) ||
          (dependencyProjectNames.has(project.name) &&
            !(requestedProjectSet.size > 0 && requestedProjectSet.has(project.name)));
        const cliWorkDir = opts.cwd ? resolve(opts.cwd) : process.cwd();
        const projFlowDirs =
          !isDependencyOrTeardown && rawCliFlowPaths.length > 0
            ? rawCliFlowPaths.map((p) => resolve(cliWorkDir, p))
            : [resolveFromConfig(project.flowDir ?? config.flowDir ?? "./flows")];
        const projPlatforms: Platform[] =
          opts.platforms.length > 0
            ? opts.platforms
            : project.platform
              ? [project.platform]
              : config.platforms && config.platforms.length > 0
                ? config.platforms
                : ["web"];
        for (const p of projPlatforms) allProjectPlatforms.add(p);
        const discovered = await discoverProjectFlows(project, projFlowDirs, projPlatforms);
        if (!discovered.ok) return discovered.success;
        const matched = applyProjectShard(project, discovered.matched);
        if (matched.length === 0) {
          console.log(`[project:${project.name}] No matching flows, skipping.`);
          return true;
        }
        const projConfig: ProvConfig = {
          ...config,
          projects: undefined,
          webServer: undefined,
          apps: {
            ...config.apps,
            ...(project.baseUrl ? { web: { ...config.apps?.web, url: project.baseUrl } } : {}),
          },
          execution: {
            ...config.execution,
            web: {
              ...config.execution?.web,
              ...project.use,
              ...(project.browser ? { browser: project.browser } : {}),
              ...(project.storageState
                ? { storageState: resolveFromConfig(project.storageState) }
                : {}),
            },
          },
          defaults: {
            ...config.defaults,
            ...(project.retries !== undefined ? { retries: project.retries } : {}),
          },
        };

        const effectiveProjWorkers =
          allocatedWorkers !== undefined
            ? Math.max(1, allocatedWorkers)
            : (opts.workers ?? projConfig.defaults?.workers);
        const scopedProjConfig: ProvConfig =
          effectiveProjWorkers !== undefined
            ? {
                ...projConfig,
                defaults: {
                  ...projConfig.defaults,
                  workers: effectiveProjWorkers,
                },
              }
            : projConfig;
        const scopedOpts: TestCommandOptions =
          allocatedWorkers !== undefined ? { ...opts, workers: effectiveProjWorkers } : opts;

        // Honor --processes / defaults.processes inside project runs too (3.12)
        const projMaxWorkersPerProc = scopedProjConfig.defaults?.maxWorkersPerProcess;
        const projRequestedProcesses = scopedOpts.processes ?? scopedProjConfig.defaults?.processes;
        const projRequestedWorkers = effectiveProjWorkers ?? projRequestedProcesses;
        if (
          projRequestedWorkers &&
          !scopedOpts.shard &&
          !scopedOpts.watch &&
          !scopedOpts.device &&
          !process.env.SPANA_WORKER_PROCESS &&
          cliEntry
        ) {
          const orderedProjUnits = buildOrderedWorkUnits(matched);
          const projPlan = planProcessPool(
            projRequestedWorkers,
            projMaxWorkersPerProc,
            projRequestedProcesses,
          );
          const effectiveProjProcs = Math.min(
            projPlan.processCount,
            Math.max(1, orderedProjUnits.length),
          );
          const effectiveProjPlan = planProcessPool(
            projRequestedWorkers,
            projMaxWorkersPerProc,
            effectiveProjProcs,
          );
          if (effectiveProjPlan.processCount > 1) {
            console.log(
              `\n[project:${project.name}] Running ${matched.length} flow(s) across ${effectiveProjPlan.processCount} OS processes (${effectiveProjPlan.workersPerProcess.join("+")} workers)...`,
            );
            const queueServer = await startSharedFlowQueueServer(
              orderedProjUnits.map((u) => u.map((f) => f.name)),
              { claimOf: queueClaimOf(matched, config.scheduling), locks: scheduleLocks },
            );
            const runTag = `${Date.now()}-${Math.floor(Math.random() * 10_000)}`;
            const baseWarmScope =
              scopedProjConfig.execution?.web?.warmBrowserScope ??
              `mp-proj-${project.name}-${runTag}`;
            let offsetCursor = 0;
            try {
              const poolResult = await runMultiProcessPool({
                queue: queueServer,
                expectedFlowNames: orderedProjUnits.flat().map((f) => f.name),
                platform: projPlatforms[0],
                totalWorkers: projRequestedWorkers,
                maxWorkersPerProcess: projMaxWorkersPerProc,
                processes: effectiveProjPlan.processCount,
                buildShardCommand: (shardIndex, _shardTotal, workerCount) => {
                  const shardOutDir = join(tmpdir(), `spana-mp-proj-${runTag}-p${shardIndex}`);
                  const reportPath = join(shardOutDir, "results.json");
                  const myOffset = offsetCursor;
                  offsetCursor += workerCount;
                  const args = [
                    cliEntry,
                    "test",
                    ...(!isDependencyOrTeardown && rawCliFlowPaths.length > 0
                      ? rawCliFlowPaths
                      : []),
                    "--project",
                    project.name,
                    "--platform",
                    projPlatforms.join(","),
                    "--workers",
                    String(workerCount),
                    "--reporter",
                    "json",
                    "--pass-with-no-tests",
                    ...(scopedOpts.browser ? ["--browser", scopedOpts.browser] : []),
                    ...(configPath ? ["--config", configPath] : []),
                    ...(!isDependencyOrTeardown && scopedOpts.tags
                      ? scopedOpts.tags.flatMap((t) => ["--tag", t])
                      : []),
                    ...(!isDependencyOrTeardown && scopedOpts.grep
                      ? ["--grep", scopedOpts.grep]
                      : []),
                    ...(!isDependencyOrTeardown && scopedOpts.grepInvert
                      ? ["--grep-invert", scopedOpts.grepInvert]
                      : []),
                    ...(scopedOpts.retries !== undefined
                      ? ["--retries", String(scopedOpts.retries)]
                      : []),
                    ...(scopedOpts.jsCoverage ? ["--js-coverage"] : []),
                    ...(scopedOpts.recordImpact ? ["--record-impact"] : []),
                    ...(scopedOpts.trace ? ["--trace"] : []),
                    ...(scopedOpts.headed ? ["--headed"] : []),
                    ...(scopedOpts.bail !== undefined ? ["--bail", String(scopedOpts.bail)] : []),
                  ];
                  return {
                    command: process.execPath,
                    args,
                    cwd: opts.cwd ? resolve(opts.cwd) : undefined,
                    env: {
                      SPANA_WORKER_PROCESS: "1",
                      SPANA_QUEUE_URL: queueServer.url,
                      SPANA_OUTPUT_DIR: shardOutDir,
                      SPANA_WORKER_REPORT_PATH: reportPath,
                      SPANA_WORKER_INDEX_OFFSET: String(myOffset),
                      SPANA_WORKER_COUNT: String(projRequestedWorkers),
                      ...(workerCount === 1 ? { SPANA_WORKER_INDEX: String(myOffset) } : {}),
                      SPANA_WARM_SCOPE: `${baseWarmScope}-p${shardIndex}`,
                    },
                    reportJsonPath: reportPath,
                  };
                },
              });
              allProjectResults.push(...poolResult.results);
              console.log(
                `[project:${project.name}] ${poolResult.passed} passed, ${poolResult.failed} failed, ${poolResult.skipped} skipped`,
              );
              return poolResult.failed === 0;
            } finally {
              await queueServer.close();
            }
          }
        }

        console.log(`\n[project:${project.name}] Running ${matched.length} flow(s)...`);
        const runtimes: RuntimeHandle[] = [];
        const useParallelWorkers = Boolean(
          scopedOpts.parallel ||
          scopedOpts.devices ||
          (effectiveProjWorkers !== undefined && effectiveProjWorkers > 1),
        );
        try {
          const platformConfigs =
            executionMode === "local" && useParallelWorkers
              ? await buildParallelPlatformConfigs(
                  projPlatforms,
                  capWorkersAtFlows(scopedOpts, matched.length),
                  scopedProjConfig,
                  runtimes,
                  resolveFromConfig,
                )
              : await buildSerialPlatformConfigs(
                  projPlatforms,
                  scopedOpts,
                  scopedProjConfig,
                  runtimes,
                  executionMode,
                  scopedOpts.appiumUrl ??
                    process.env.SPANA_APPIUM_URL ??
                    scopedProjConfig.execution?.appium?.serverUrl,
                  scopedProjConfig.execution?.appium ?? {},
                  undefined,
                  null,
                  resolveFromConfig,
                );
          const redactProjResult = <T extends import("../core/engine.js").TestResult>(r: T): T => {
            if (!r.error) return r;
            return {
              ...r,
              error: {
                ...r.error,
                message: projRedactor.redact(r.error.message),
                stack: r.error.stack ? projRedactor.redact(r.error.stack) : undefined,
                suggestion: r.error.suggestion
                  ? projRedactor.redact(r.error.suggestion)
                  : undefined,
              },
            };
          };
          const remoteQueue = process.env.SPANA_QUEUE_URL
            ? createQueuedFlowClaimer(process.env.SPANA_QUEUE_URL, matched)
            : undefined;
          const onResult = createResultHandler(projReporters, redactProjResult, projRedactor, opts);
          const orchResult = await orchestrate(matched, platformConfigs, {
            retries: opts.retries ?? projConfig.defaults?.retries ?? 0,
            bail: opts.bail,
            claimNextWorkUnit: remoteQueue?.claim,
            releaseWorkUnit: remoteQueue?.release,
            scheduling: config.scheduling,
            scheduleLocks,
            project: project.name,
            parallelPlatforms: useParallelWorkers || projConfig.parallelPlatforms,
            onFlowStart(name, platform, workerName) {
              for (const reporter of projReporters) {
                reporter.onFlowStart?.(name, platform, workerName);
              }
            },
            onResult,
          });
          allProjectResults.push(...orchResult.results.map(redactProjResult));
          console.log(
            `[project:${project.name}] ${orchResult.passed} passed, ${orchResult.failed} failed, ${orchResult.skipped} skipped`,
          );
          return orchResult.failed === 0;
        } finally {
          await Promise.all(runtimes.map((rt) => rt.cleanup().catch(() => {})));
        }
      };

      // True shared dynamic cross-project worker pool across all projects in each dependency wave:
      // - Strictly caps total concurrent workers across the entire wave to `globalWorkerBudget`.
      // - Eliminates static per-project worker starvation so as soon as smaller projects drain,
      //   all N workers immediately help drain remaining larger projects in the same wave.
      // - Shares warm Chromium browser processes across projects with matching launch configs
      //   and reuses warm drivers with zero switch cost when adjacent projects share driver config.
      const globalWorkerBudget = Math.max(1, opts.workers ?? config.defaults?.workers ?? 1);
      // A project's own `workers`; a worker process already got its share from the parent.
      const projectWorkers = (project: import("../core/projects.js").ProjectConfig) =>
        process.env.SPANA_WORKER_PROCESS ? undefined : project.workers;
      const redactWaveResult = <T extends TestResult>(r: T): T => {
        if (!r.error) return r;
        return {
          ...r,
          error: {
            ...r.error,
            message: projRedactor.redact(r.error.message),
            stack: r.error.stack ? projRedactor.redact(r.error.stack) : undefined,
            suggestion: r.error.suggestion ? projRedactor.redact(r.error.suggestion) : undefined,
          },
        };
      };
      const waveOnResult = createResultHandler(projReporters, redactWaveResult, projRedactor, opts);
      const emitWaveResult = (result: TestResult, workerName?: string) => {
        const payload = workerName ? ({ ...result, workerName } as TestResult) : result;
        waveOnResult(payload);
      };

      /** Runs one wave; returns whether each project of it passed. */
      const executeWaveDynamicPool = async (
        wave: import("../core/projects.js").ProjectConfig[],
      ): Promise<Map<string, boolean>> => {
        const outcomes = new Map<string, boolean>(wave.map((p) => [p.name, true]));
        if (wave.length === 1) {
          const only = wave[0]!;
          outcomes.set(
            only.name,
            await executeProject(only, projectWorkers(only) ?? globalWorkerBudget),
          );
          return outcomes;
        }
        // Projects of one wave run at the same time: exclusive flows and locks hold across them.
        const waveLocks = new ScheduleLocks();

        interface PreparedSharedWebProject {
          project: import("../core/projects.js").ProjectConfig;
          projConfig: ProvConfig;
          matched: import("../api/flow.js").FlowDefinition[];
          results: TestResult[];
        }

        const sharedWebProjects: PreparedSharedWebProject[] = [];
        const fallbackProjects: import("../core/projects.js").ProjectConfig[] = [];
        const eligibleWebProjects: Array<{
          project: import("../core/projects.js").ProjectConfig;
          projConfig: ProvConfig;
          projFlowDirs: string[];
          projPlatforms: Platform[];
        }> = [];

        for (const project of wave) {
          const isDependencyOrTeardown =
            teardownProjectNames.has(project.name) ||
            (dependencyProjectNames.has(project.name) &&
              !(requestedProjectSet.size > 0 && requestedProjectSet.has(project.name)));
          const cliWorkDir = opts.cwd ? resolve(opts.cwd) : process.cwd();
          const projFlowDirs =
            !isDependencyOrTeardown && rawCliFlowPaths.length > 0
              ? rawCliFlowPaths.map((p) => resolve(cliWorkDir, p))
              : [resolveFromConfig(project.flowDir ?? config.flowDir ?? "./flows")];
          const projPlatforms: Platform[] =
            opts.platforms.length > 0
              ? opts.platforms
              : project.platform
                ? [project.platform]
                : config.platforms && config.platforms.length > 0
                  ? config.platforms
                  : ["web"];
          for (const p of projPlatforms) allProjectPlatforms.add(p);

          const projConfig: ProvConfig = {
            ...config,
            projects: undefined,
            webServer: undefined,
            apps: {
              ...config.apps,
              ...(project.baseUrl ? { web: { ...config.apps?.web, url: project.baseUrl } } : {}),
            },
            execution: {
              ...config.execution,
              web: {
                ...config.execution?.web,
                ...project.use,
                ...(project.browser ? { browser: project.browser } : {}),
                ...(project.storageState
                  ? { storageState: resolveFromConfig(project.storageState) }
                  : {}),
              },
            },
            defaults: {
              ...config.defaults,
              ...(project.retries !== undefined ? { retries: project.retries } : {}),
            },
          };

          const requestedProcesses = opts.processes ?? projConfig.defaults?.processes;
          const canUseSharedWebPool =
            executionMode === "local" &&
            !opts.device &&
            !opts.devices &&
            !process.env.SPANA_WORKER_PROCESS &&
            !(requestedProcesses && requestedProcesses > 1) &&
            projPlatforms.length === 1 &&
            projPlatforms[0] === "web" &&
            !projConfig.hooks?.beforeAll &&
            !projConfig.hooks?.afterAll &&
            !projConfig.apps?.web?.bridge &&
            !projConfig.execution?.bridge &&
            !resolveDriverAdapter("web", projConfig.execution?.web?.engine);

          if (!canUseSharedWebPool) {
            fallbackProjects.push(project);
            continue;
          }

          eligibleWebProjects.push({ project, projConfig, projFlowDirs, projPlatforms });
        }

        const discoveredWebProjects = await Promise.all(
          eligibleWebProjects.map(async (entry) => ({
            project: entry.project,
            projConfig: entry.projConfig,
            discovered: await discoverProjectFlows(
              entry.project,
              entry.projFlowDirs,
              entry.projPlatforms,
            ),
          })),
        );

        for (const { project, projConfig, discovered } of discoveredWebProjects) {
          if (!discovered.ok) {
            if (!discovered.success) outcomes.set(project.name, false);
            continue;
          }
          const matched = applyProjectShard(project, discovered.matched);
          if (matched.length === 0) {
            console.log(`[project:${project.name}] No matching flows, skipping.`);
            continue;
          }
          sharedWebProjects.push({
            project,
            projConfig,
            matched,
            results: [],
          });
        }

        if (sharedWebProjects.length > 0) {
          interface WaveWorkItem {
            projIndex: number;
            unit: import("../api/flow.js").FlowDefinition[];
          }
          const queue: WaveWorkItem[] = [];
          for (let pIdx = 0; pIdx < sharedWebProjects.length; pIdx++) {
            const sp = sharedWebProjects[pIdx]!;
            const focused = focusFlows(sp.matched);
            const units = buildOrderedWorkUnits(focused);
            console.log(`\n[project:${sp.project.name}] Running ${focused.length} flow(s)...`);
            for (const unit of units) {
              queue.push({ projIndex: pIdx, unit });
            }
          }

          if (queue.length > 0) {
            const workerCount = Math.min(globalWorkerBudget, queue.length);
            const wavePool = createSharedWebWavePool(workerCount);
            const workerOffset =
              Number.parseInt(process.env.SPANA_WORKER_INDEX_OFFSET ?? "0", 10) || 0;
            const bailLimit = opts.bail;
            let failureCount = 0;
            const waveScheduler = createWorkScheduler(
              queue.map((item) => [item]),
              {
                claimOf: ([item]) => {
                  const project = sharedWebProjects[item!.projIndex]!.project;
                  return unitClaim(
                    item!.unit,
                    config.scheduling,
                    projectWorkers(project)
                      ? [{ key: `project:${project.name}`, max: projectWorkers(project)! }]
                      : undefined,
                  );
                },
                locks: waveLocks,
              },
            );

            const runPoolWorker = async (slotIdx: number) => {
              const workerName = workerCount > 1 ? `Chromium #${slotIdx + 1}` : "web";
              const workerIndex = workerOffset + slotIdx;
              let currentDriverKey: string | null = null;
              let currentRuntime: RuntimeResult | null = null;
              // hooks.beforeWorker / afterWorker run once per worker per project.
              const workerHooksByProject = new Map<string, ReturnType<typeof createWorkerHooks>>();
              const hooksFor = (sp: PreparedSharedWebProject) => {
                let h = workerHooksByProject.get(sp.project.name);
                if (!h) {
                  h = createWorkerHooks(sp.projConfig.hooks, {
                    workerIndex,
                    parallelIndex: workerIndex,
                    workerCount,
                    platform: "web",
                    project: sp.project.name,
                  });
                  workerHooksByProject.set(sp.project.name, h);
                }
                return h;
              };

              try {
                while (true) {
                  if (bailLimit !== undefined && failureCount >= bailLimit) break;
                  const lease = await waveScheduler.next();
                  if (!lease) break;
                  const { projIndex, unit } = lease.unit[0]!;
                  const sp = sharedWebProjects[projIndex]!;
                  try {
                    if (unit.every((f) => Boolean(getFlowSkip(f, "web")))) {
                      for (const f of unit) {
                        const skip = getFlowSkip(f, "web")!;
                        sp.results.push(skip);
                        emitWaveResult(skip, workerName);
                      }
                      continue;
                    }

                    try {
                      const neededKey = getWebDriverReuseKey(sp.projConfig, workerIndex);
                      if (currentDriverKey !== neededKey || !currentRuntime) {
                        if (currentRuntime) {
                          await currentRuntime.runtime.cleanup().catch(() => {});
                          currentRuntime = null;
                          currentDriverKey = null;
                        }
                        currentRuntime = await wavePool.acquireRuntime(
                          slotIdx,
                          sp.projConfig,
                          workerIndex,
                        );
                        currentDriverKey = neededKey;
                      }

                      const flowEngineConfig: EngineConfig = {
                        ...currentRuntime.engineConfig,
                        debugOnFailure: opts.debugOnFailure,
                        updateBaselines: opts.updateBaselines,
                        workerIndex,
                        parallelIndex: workerIndex,
                      };
                      const projRetries = opts.retries ?? sp.projConfig.defaults?.retries ?? 0;
                      let serialFailed = false;

                      for (const flow of unit) {
                        if (serialFailed) {
                          const skipped: TestResult = {
                            name: flow.name,
                            platform: "web",
                            status: "skipped",
                            skipReason:
                              "Skipped because an earlier flow in this serial suite failed",
                            durationMs: 0,
                            ...(flow.config.tags ? { tags: flow.config.tags } : {}),
                            ...(flow.config.annotations
                              ? { annotations: flow.config.annotations }
                              : {}),
                          };
                          sp.results.push(skipped);
                          emitWaveResult(skipped, workerName);
                          continue;
                        }
                        if (bailLimit !== undefined && failureCount >= bailLimit) {
                          const skipped: TestResult = getFlowSkip(flow, "web") ?? {
                            name: flow.name,
                            platform: "web",
                            status: "skipped",
                            skipReason: "Skipped due to bail limit",
                            durationMs: 0,
                            ...(flow.config.tags ? { tags: flow.config.tags } : {}),
                          };
                          sp.results.push(skipped);
                          emitWaveResult(skipped, workerName);
                          continue;
                        }
                        const skip = getFlowSkip(flow, "web");
                        if (skip) {
                          sp.results.push(skip);
                          emitWaveResult(skip, workerName);
                          continue;
                        }

                        const flowRetries = flow.config.retries ?? projRetries;
                        await hooksFor(sp).start();
                        for (const reporter of projReporters) {
                          reporter.onFlowStart?.(flow.name, "web", workerName);
                        }
                        let res = await executeFlowSafely(
                          flow,
                          currentRuntime.runtime.driver,
                          flowEngineConfig,
                        );
                        let attempts = 1;
                        while (res.status === "failed" && attempts <= flowRetries) {
                          if (bailLimit !== undefined && failureCount >= bailLimit) break;
                          res = await executeFlowSafely(
                            flow,
                            currentRuntime.runtime.driver,
                            flowEngineConfig,
                          );
                          attempts++;
                        }
                        if (res.status === "passed" && attempts > 1) {
                          res.flaky = true;
                        }
                        res.attempts = attempts;
                        const redacted = redactWaveResult(res);
                        sp.results.push(redacted);
                        if (redacted.status === "failed") {
                          failureCount++;
                          if (unit.length > 1) serialFailed = true;
                        }
                        emitWaveResult(redacted, workerName);
                      }
                    } catch (error) {
                      // Browser launch, a driver swap or beforeWorker failed: fail this unit's flows
                      // that have no result yet with the reason, drop the runtime, and keep pulling
                      // work (a failed beforeWorker stops this worker).
                      const reason = `worker ${workerName} failed: ${error instanceof Error ? error.message : String(error)}`;
                      const lost = missingResults(
                        unit.map((flow) => ({ flow, platform: "web" as const })),
                        sp.results,
                        () => reason,
                      );
                      for (const m of lost) {
                        const redacted = redactWaveResult(m);
                        sp.results.push(redacted);
                        failureCount++;
                        emitWaveResult(redacted, workerName);
                      }
                      if (currentRuntime) {
                        await currentRuntime.runtime.cleanup().catch(() => {});
                      }
                      currentRuntime = null;
                      currentDriverKey = null;
                      if (error instanceof Error && error.name === "WorkerHookError") break;
                    }
                  } finally {
                    lease.release();
                  }
                }
              } finally {
                await Promise.all(Array.from(workerHooksByProject.values(), (h) => h.finish()));
                if (currentRuntime) {
                  await currentRuntime.runtime.cleanup().catch(() => {});
                }
              }
            };

            try {
              await Promise.all(
                Array.from({ length: workerCount }, (_, s) => runPoolWorker(s)),
              ).finally(() => waveScheduler.close());

              if (bailLimit !== undefined && failureCount >= bailLimit) {
                for (const [item] of waveScheduler.takeRemaining()) {
                  const { projIndex, unit } = item!;
                  const sp = sharedWebProjects[projIndex]!;
                  for (const flow of unit) {
                    const skipped: TestResult = getFlowSkip(flow, "web") ?? {
                      name: flow.name,
                      platform: "web",
                      status: "skipped",
                      skipReason: "Skipped due to bail limit",
                      durationMs: 0,
                      attempts: 0,
                      ...(flow.config.tags ? { tags: flow.config.tags } : {}),
                    };
                    sp.results.push(skipped);
                    waveOnResult(skipped);
                  }
                }
              }
            } finally {
              await wavePool.closeAll();
            }
          }

          for (const sp of sharedWebProjects) {
            // Invariant: every flow queued for this project has a result.
            const lost = missingResults(
              focusFlows(sp.matched).map((flow) => ({ flow, platform: "web" as const })),
              sp.results,
              () => "the shared web pool finished without a result for it",
            );
            warnMissing(`project ${sp.project.name}`, lost);
            for (const m of lost) {
              sp.results.push(m);
              waveOnResult(m);
            }
            allProjectResults.push(...sp.results);
            const passed = sp.results.filter((r) => r.status === "passed").length;
            const failed = sp.results.filter((r) => r.status === "failed").length;
            const skipped = sp.results.filter((r) => r.status === "skipped").length;
            console.log(
              `[project:${sp.project.name}] ${passed} passed, ${failed} failed, ${skipped} skipped`,
            );
            if (failed > 0) outcomes.set(sp.project.name, false);
          }
        }

        if (fallbackProjects.length > 0) {
          const maxConcurrentProjects = Math.min(fallbackProjects.length, globalWorkerBudget);
          const baseWorkersPerProj = Math.max(
            1,
            Math.floor(globalWorkerBudget / maxConcurrentProjects),
          );
          const extraWorkerSlots =
            fallbackProjects.length <= globalWorkerBudget
              ? globalWorkerBudget - baseWorkersPerProj * maxConcurrentProjects
              : 0;
          const fallbackOutcomes: boolean[] = Array.from(
            { length: fallbackProjects.length },
            () => true,
          );
          let nextFbIdx = 0;
          const runFbSlot = async (slotIdx: number) => {
            const slotBudget = baseWorkersPerProj + (slotIdx < extraWorkerSlots ? 1 : 0);
            while (true) {
              const idx = nextFbIdx++;
              if (idx >= fallbackProjects.length) break;
              const fbProject = fallbackProjects[idx]!;
              fallbackOutcomes[idx] = await executeProject(
                fbProject,
                Math.min(slotBudget, projectWorkers(fbProject) ?? slotBudget),
                waveLocks,
              );
            }
          };
          await Promise.all(Array.from({ length: maxConcurrentProjects }, (_, s) => runFbSlot(s)));
          fallbackProjects.forEach((p, i) => {
            if (!fallbackOutcomes[i]) outcomes.set(p.name, false);
          });
        }

        return outcomes;
      };

      // A project runs unless a project in its `dependencies` failed or was not run.
      // `runAfter` only orders: a failure there does not stop this project (the run still fails).
      const notOk = new Set<string>();
      for (const wave of plan.waves) {
        const runnable: typeof wave = [];
        for (const project of wave) {
          const failedDeps = (project.dependencies ?? []).filter((d) => notOk.has(d));
          if (failedDeps.length > 0) {
            notOk.add(project.name);
            allPassed = false;
            console.log(
              `\nNot running project ${project.name}: it depends on ${failedDeps.join(", ")}, which failed or did not run. Its flows are not in the totals below. (Use \`runAfter\` instead of \`dependencies\` to run it after them regardless.)`,
            );
          } else {
            runnable.push(project);
          }
        }
        if (runnable.length === 0) continue;
        const outcomes = await executeWaveDynamicPool(runnable);
        for (const [name, ok] of outcomes) {
          if (!ok) {
            notOk.add(name);
            allPassed = false;
          }
        }
      }
      for (const td of plan.teardowns) {
        const tdOk = await executeProject(td, projectWorkers(td) ?? globalWorkerBudget);
        if (!tdOk) allPassed = false;
      }

      const projDurationMs = Date.now() - projectsStart;
      const projSummary = summarizeTestResults(allProjectResults, projDurationMs, allPassed);
      for (const reporter of projReporters) {
        reporter.onRunComplete({
          total: projSummary.total,
          passed: projSummary.passed,
          failed: projSummary.failed,
          skipped: projSummary.skipped,
          flaky: projSummary.flaky,
          durationMs: projDurationMs,
          platformDurations:
            allProjectPlatforms.size === 1
              ? { [[...allProjectPlatforms][0]!]: projDurationMs }
              : undefined,
          results: allProjectResults,
          platforms: [...allProjectPlatforms],
        });
      }
      await writeWorkerProcessReport(allProjectResults);
      const projPerf = await finalizeWebPerfProfile(
        allProjectResults,
        config,
        resolveFromConfig(config.artifacts?.outputDir ?? ".spana"),
      );
      return {
        success: allPassed && !projPerf.budgetFailed,
        watchRoots: collectWatchRoots(resolveFromConfig(config.flowDir ?? "./flows"), configPath),
        summary: projSummary,
      };
    } finally {
      await webServers.stopAll();
    }
  }

  const platforms: Platform[] =
    opts.platforms.length > 0
      ? opts.platforms
      : config.platforms && config.platforms.length > 0
        ? config.platforms
        : ["web"];

  const workDir = opts.cwd ? resolve(opts.cwd) : process.cwd();
  const resolvedTimingsFile = opts.timingsFile
    ? resolve(workDir, opts.timingsFile)
    : config.defaults?.timingsFile;
  const resolvedWriteTimingsFile = opts.writeTimingsFile
    ? resolve(workDir, opts.writeTimingsFile)
    : undefined;
  const rawCliPaths =
    opts.flowPaths && opts.flowPaths.length > 0
      ? opts.flowPaths
      : opts.flowPath
        ? [opts.flowPath]
        : [];
  const flowDirs =
    rawCliPaths.length > 0
      ? rawCliPaths.map((p) => resolve(workDir, p))
      : [resolveFromConfig(config.flowDir ?? "./flows")];
  const flowDir = flowDirs[0]!;

  if (opts.listOnly) {
    const listed = await discoverAndFilterFlows({
      flowDir,
      flowDirs,
      cwd: workDir,
      configPath,
      tags: opts.tags,
      grep: opts.grep,
      grepInvert: opts.grepInvert,
      passWithNoTests: opts.passWithNoTests,
      platforms,
      shard: opts.shard,
      timingsFile: resolvedTimingsFile,
      lastFailed: opts.lastFailed,
      changed: opts.changed,
      changedSince: opts.changedSince,
      filters: config.filters,
      outputDir: config.artifacts?.outputDir ?? resolveFromConfig("./spana-output"),
    });
    if (!listed.ok) {
      return {
        success: listed.success,
        watchRoots: listed.watchRoots,
        summary: emptyTestCommandResult(listed.success, Date.now() - runStartedAt),
      };
    }
    const items = listed.selectedLoadedFlows.map((item) => ({
      name: item.flow.name,
      sourcePath: item.sourcePath,
      tags: item.flow.config.tags ?? [],
      platforms: item.flow.config.platforms ?? platforms,
      skip: Boolean(item.flow.config.skip),
      fixme: Boolean(item.flow.config.fixme),
      only: Boolean(item.flow.config.only),
    }));
    if (opts.json) {
      console.log(JSON.stringify({ count: items.length, flows: items }, null, 2));
    } else {
      console.log(`Found ${items.length} flow(s):`);
      for (const item of items) {
        const tagsText = item.tags.length > 0 ? ` [${item.tags.join(", ")}]` : "";
        const flags = [item.only ? "only" : "", item.skip ? "skip" : "", item.fixme ? "fixme" : ""]
          .filter(Boolean)
          .join(",");
        const flagText = flags ? ` (${flags})` : "";
        console.log(`  • ${item.name}${tagsText}${flagText} — ${item.sourcePath}`);
      }
    }
    return {
      success: true,
      watchRoots: listed.watchRoots,
      summary: emptyTestCommandResult(true, Date.now() - runStartedAt),
    };
  }

  // Resolve explicit device targeting
  let targetDevice: import("../device/discover.js").DiscoveredDevice | null = null;
  if (opts.device) {
    const deviceResult = await resolveTargetDevice(opts.device, platforms, opts.platforms);
    if (!deviceResult.ok) {
      return {
        success: deviceResult.success,
        watchRoots: collectWatchRoots(flowDir, configPath),
        summary: emptyTestCommandResult(deviceResult.success, Date.now() - runStartedAt),
      };
    }
    targetDevice = deviceResult.device;
    platforms.length = 0;
    platforms.push(...deviceResult.platforms);
  }

  const reporterNames = opts.reporter?.trim()
    ? opts.reporter
    : config.reporters && config.reporters.length > 0
      ? config.reporters.join(",")
      : "console";

  // 2. Discover flows & step definitions while speculatively pre-launching web browser
  //    and loading prior run duration hints for longest-first parallel scheduling.
  const outputDir = config.artifacts?.outputDir ?? resolveFromConfig("./spana-output");

  // Dynamic multi-process worker pool: triggered explicitly via `--processes M`
  // OR automatically when `--workers` exceeds `maxWorkersPerProcess` (default 8).
  // Uses a shared loopback HTTP longest-first work-stealing queue so every OS process
  // gets isolated JS heap + warm daemon scope with zero static-shard tail stragglers.
  const maxWorkersPerProcess = config.defaults?.maxWorkersPerProcess;
  const requestedProcesses = opts.processes ?? config.defaults?.processes;
  const requestedWorkers = opts.workers ?? config.defaults?.workers ?? requestedProcesses;
  const cliEntrypoint = resolveSpanaCliEntrypoint();
  if (
    requestedWorkers &&
    !opts.shard &&
    !opts.watch &&
    !opts.validateConfigOnly &&
    !opts.device &&
    !process.env.SPANA_WORKER_PROCESS &&
    cliEntrypoint
  ) {
    const plan = planProcessPool(requestedWorkers, maxWorkersPerProcess, requestedProcesses);
    if (plan.processCount > 1) {
      const [mpFlowResult, mpPriorRunState, mpTimingsHints] = await Promise.all([
        discoverAndFilterFlows({
          flowDir,
          flowDirs,
          cwd: workDir,
          configPath,
          tags: opts.tags,
          grep: opts.grep,
          grepInvert: opts.grepInvert,
          passWithNoTests: opts.passWithNoTests,
          platforms,
          timingsFile: resolvedTimingsFile,
          lastFailed: opts.lastFailed,
          changed: opts.changed,
          changedSince: opts.changedSince,
          filters: config.filters,
          outputDir,
        }),
        readLastRunState(createLastRunStatePath(outputDir)),
        resolvedTimingsFile ? readDurationHintsFile(resolvedTimingsFile) : Promise.resolve({}),
      ]);
      if (!mpFlowResult.ok) {
        return {
          success: mpFlowResult.success,
          watchRoots: mpFlowResult.watchRoots,
          summary: emptyTestCommandResult(mpFlowResult.success, Date.now() - runStartedAt),
        };
      }

      const mpDurationHints = {
        ...mpTimingsHints,
        ...extractDurationHints(mpPriorRunState),
      };
      // Group serial suites FIRST before sorting units by duration hints so serial groups stay intact across --processes (2.5)
      const orderedUnits = buildOrderedWorkUnits(mpFlowResult.selectedFlows, mpDurationHints);
      const totalFlowCountMp = orderedUnits.reduce((acc, u) => acc + u.length, 0);
      const effectiveProcesses = Math.min(plan.processCount, Math.max(1, orderedUnits.length));
      const effectivePlan = planProcessPool(
        requestedWorkers,
        maxWorkersPerProcess,
        effectiveProcesses,
      );

      if (effectivePlan.processCount > 1) {
        console.log(
          `Running ${totalFlowCountMp} flow(s) across ${effectivePlan.processCount} OS processes (${effectivePlan.workersPerProcess.join("+")} workers, dynamic longest-first queue)...\n`,
        );
        const { redactor, reporters } = await setupReporters(
          reporterNames,
          config,
          resolveFromConfig,
          opts.appiumUrl,
          opts,
          mpFlowResult.filterSummaries,
        );
        const queueServer = await startSharedFlowQueueServer(
          orderedUnits.map((unit) => unit.map((f) => f.name)),
          { claimOf: queueClaimOf(orderedUnits.flat(), config.scheduling) },
        );
        const runTag = `${Date.now()}-${Math.floor(Math.random() * 10_000)}`;
        const baseWarmScope = config.execution?.web?.warmBrowserScope ?? `mp-${runTag}`;
        const shardOutDirs: string[] = [];
        let workerIndexOffsetCursor = 0;

        // Build a real parent hook runtime when beforeAll/afterAll is configured in --processes mode (3.11)
        const hookPlatform = platforms[0] ?? "web";
        let parentHookRuntime: RuntimeResult | undefined;
        const createParentHookContext = async () => {
          if (!parentHookRuntime) {
            if (hookPlatform === "web") {
              parentHookRuntime = await buildWebRuntime(config);
            } else if (hookPlatform === "electron") {
              parentHookRuntime = await buildElectronRuntime(config, resolveFromConfig);
            } else if (hookPlatform === "electrobun") {
              parentHookRuntime = await buildElectrobunRuntime(config, resolveFromConfig);
            } else if (hookPlatform === "android") {
              parentHookRuntime =
                (await buildLocalAndroidRuntime(config, null, resolveFromConfig)) ?? undefined;
            } else if (hookPlatform === "ios") {
              parentHookRuntime =
                (await buildLocalIOSRuntime(config, null, resolveFromConfig)) ?? undefined;
            }
          }
          if (!parentHookRuntime) {
            return {
              app: undefined,
              expect: undefined,
              platform: hookPlatform,
              workerIndex: 0,
              parallelIndex: 0,
            };
          }
          const { runtime: hookRt, engineConfig: hookEngineCfg } = parentHookRuntime;
          const hookApp = createPromiseApp(
            hookRt.driver,
            hookEngineCfg.appId,
            hookEngineCfg.coordinatorConfig,
            undefined,
            {
              platform: hookPlatform,
              storybook: hookEngineCfg.storybook,
              launchOptions: hookEngineCfg.launchOptions,
              visualRegression: hookEngineCfg.visualRegression,
            },
          );
          const hookExpect = createPromiseExpect(
            hookRt.driver,
            hookEngineCfg.coordinatorConfig,
            undefined,
            {
              flowFilePath: "",
              flowName: "beforeAll/afterAll",
              platform: hookPlatform,
              updateBaselines: opts.updateBaselines ?? false,
            },
            hookEngineCfg.visualRegression,
          );
          return {
            app: hookApp,
            expect: hookExpect,
            platform: hookPlatform,
            workerIndex: 0,
            parallelIndex: 0,
          };
        };

        try {
          // Run global config.hooks.beforeAll once in parent process (3.11)
          if (config.hooks?.beforeAll) {
            const hookCtx = await createParentHookContext();
            await config.hooks.beforeAll(hookCtx);
            // If no afterAll hook exists, release the hook runtime before spawning child workers
            if (!config.hooks.afterAll && parentHookRuntime) {
              await parentHookRuntime.runtime.cleanup().catch(() => {});
              parentHookRuntime = undefined;
            }
          }
          const poolResult = await runMultiProcessPool({
            queue: queueServer,
            expectedFlowNames: orderedUnits.flat().map((f) => f.name),
            platform: platforms[0],
            totalWorkers: requestedWorkers,
            maxWorkersPerProcess,
            processes: effectivePlan.processCount,
            buildShardCommand: (shardIndex, _shardTotal, workerCount) => {
              const shardOutDir = join(tmpdir(), `spana-mp-${runTag}-p${shardIndex}`);
              const reportPath = join(shardOutDir, "results.json");
              const myOffset = workerIndexOffsetCursor;
              workerIndexOffsetCursor += workerCount;
              shardOutDirs.push(shardOutDir);
              const args = [
                cliEntrypoint,
                "test",
                ...(rawCliPaths.length > 0 ? rawCliPaths : []),
                "--platform",
                platforms.join(","),
                "--workers",
                String(workerCount),
                "--reporter",
                "json",
                "--pass-with-no-tests",
                ...(opts.browser ? ["--browser", opts.browser] : []),
                ...(opts.configPath ? ["--config", opts.configPath] : []),
                ...(opts.tags?.flatMap((t) => ["--tag", t]) ?? []),
                ...(opts.grep ? ["--grep", opts.grep] : []),
                ...(opts.grepInvert ? ["--grep-invert", opts.grepInvert] : []),
                ...(opts.changedSince ? ["--changed-since", opts.changedSince] : []),
                ...(opts.retries !== undefined ? ["--retries", String(opts.retries)] : []),
                ...(opts.jsCoverage ? ["--js-coverage"] : []),
                ...(opts.recordImpact ? ["--record-impact"] : []),
                ...(opts.trace ? ["--trace"] : []),
                ...(opts.headed ? ["--headed"] : []),
                ...(opts.bail !== undefined ? ["--bail", String(opts.bail)] : []),
              ];
              return {
                command: process.execPath,
                args,
                cwd: workDir,
                env: {
                  SPANA_WORKER_PROCESS: "1",
                  SPANA_QUEUE_URL: queueServer.url,
                  SPANA_OUTPUT_DIR: shardOutDir,
                  SPANA_WORKER_REPORT_PATH: reportPath,
                  SPANA_WORKER_INDEX_OFFSET: String(myOffset),
                  SPANA_WORKER_COUNT: String(requestedWorkers),
                  ...(workerCount === 1 ? { SPANA_WORKER_INDEX: String(myOffset) } : {}),
                  SPANA_WARM_SCOPE: `${baseWarmScope}-p${shardIndex}`,
                },
                reportJsonPath: reportPath,
              };
            },
          });

          // Move child artifacts from temp shardOutDirs into the parent run outputDir and rewrite attachment paths
          const {
            cp,
            mkdir: mkdirFs,
            readdir: readdirFs,
            rm: rmFs,
          } = await import("node:fs/promises");
          const pathRewrites: Array<[string, string]> = [];
          await mkdirFs(outputDir, { recursive: true });
          try {
            const shardEntries = await Promise.all(
              shardOutDirs.map(async (shardDir) => {
                try {
                  const entries = (await readdirFs(shardDir)).filter(
                    (entry) => entry !== "results.json" && entry !== ".spana",
                  );
                  return { shardDir, entries };
                } catch {
                  // shard wrote no artifacts
                  return { shardDir, entries: [] as string[] };
                }
              }),
            );
            // Copy distinct destination entries concurrently while serializing any
            // colliding destination path across shards to avoid concurrent merge races.
            const tasksByDest = new Map<string, Array<{ src: string; dest: string }>>();
            for (const { shardDir, entries } of shardEntries) {
              for (const entry of entries) {
                const src = join(shardDir, entry);
                const dest = join(outputDir, entry);
                const group = tasksByDest.get(dest);
                if (group) group.push({ src, dest });
                else tasksByDest.set(dest, [{ src, dest }]);
              }
            }
            await Promise.all(
              Array.from(tasksByDest.values(), (group) =>
                group.reduce<Promise<void>>(
                  (chain, { src, dest }) =>
                    chain.then(async () => {
                      try {
                        await cp(src, dest, { recursive: true, force: true });
                        pathRewrites.push([src, dest]);
                      } catch {
                        // shard wrote no artifacts
                      }
                    }),
                  Promise.resolve(),
                ),
              ),
            );
          } finally {
            await Promise.all(
              shardOutDirs.map((shardDir) =>
                rmFs(shardDir, { recursive: true, force: true }).catch(() => {}),
              ),
            );
          }
          const rewriteAttachmentPath = (p: string): string => {
            for (const [src, dest] of pathRewrites) {
              if (p === src || p.startsWith(`${src}/`) || p.startsWith(`${src}\\`)) {
                return dest + p.slice(src.length);
              }
            }
            return p;
          };
          const mergedResults = poolResult.results.map((r) => ({
            ...r,
            ...(r.attachments
              ? {
                  attachments: r.attachments.map((a) => ({
                    ...a,
                    path: rewriteAttachmentPath(a.path),
                  })),
                }
              : {}),
          }));

          const redactedResults = mergedResults.map((r) =>
            r.error
              ? {
                  ...r,
                  error: {
                    ...r.error,
                    message: redactor.redact(r.error.message),
                    stack: r.error.stack ? redactor.redact(r.error.stack) : undefined,
                    suggestion: r.error.suggestion
                      ? redactor.redact(r.error.suggestion)
                      : undefined,
                  },
                }
              : r,
          );
          for (const reporter of reporters) {
            reporter.onRunComplete({
              total: redactedResults.length,
              passed: poolResult.passed,
              failed: poolResult.failed,
              skipped: poolResult.skipped,
              flaky: poolResult.flaky,
              durationMs: poolResult.totalDurationMs,
              platformDurations:
                platforms.length === 1
                  ? { [platforms[0]!]: poolResult.totalDurationMs }
                  : undefined,
              results: redactedResults,
              platforms,
            });
          }

          if (config.hooks?.afterAll) {
            try {
              const afterHookCtx = await createParentHookContext();
              await config.hooks.afterAll({
                ...afterHookCtx,
                summary: { results: redactedResults },
              });
            } catch (hookError) {
              console.warn(`afterAll hook failed: ${formatError(hookError)}`);
            }
          }

          const sourcePathsByFlowName = new Map(
            mpFlowResult.selectedLoadedFlows.map((loaded) => [loaded.flow.name, loaded.sourcePath]),
          );
          try {
            await writeLastRunState(
              createLastRunStatePath(outputDir),
              buildLastRunState({
                flowDir,
                platforms,
                results: mergedResults,
                sourcePathsByFlowName,
              }),
            );
          } catch {
            // best-effort state save
          }

          if (resolvedWriteTimingsFile) {
            try {
              await writeDurationHintsFile(resolvedWriteTimingsFile, mergedResults);
            } catch (error) {
              console.log(
                `Warning: Failed to write timings file at ${resolvedWriteTimingsFile}: ${formatError(error)}`,
              );
            }
          }

          return {
            success: poolResult.failed === 0,
            watchRoots: mpFlowResult.watchRoots,
            summary: summarizeTestResults(
              redactedResults,
              poolResult.totalDurationMs,
              poolResult.failed === 0,
            ),
          };
        } finally {
          if (parentHookRuntime) {
            await parentHookRuntime.runtime.cleanup().catch(() => {});
          }
          await queueServer.close();
        }
      }
    }
  }

  const prelaunchedWeb =
    executionMode === "local" && platforms.includes("web")
      ? speculativelyPrelaunchWebBrowser(config)
      : undefined;
  const closePrelaunchedWeb = async () => {
    if (!prelaunchedWeb?.ownsBrowser) return;
    await prelaunchedWeb.browserPromise.then((b) => b?.close?.()).catch(() => {});
    await prelaunchedWeb.cdpBrowserPromise?.then((h) => h.close()).catch(() => {});
  };

  let flowResult;
  let priorRunState;
  let externalTimingsHints: Record<string, number> = {};
  try {
    [flowResult, priorRunState, externalTimingsHints] = await Promise.all([
      discoverAndFilterFlows({
        flowDir,
        flowDirs,
        cwd: workDir,
        configPath,
        tags: opts.tags,
        grep: opts.grep,
        grepInvert: opts.grepInvert,
        passWithNoTests: opts.passWithNoTests,
        platforms,
        shard: opts.shard,
        timingsFile: resolvedTimingsFile,
        lastFailed: opts.lastFailed,
        changed: opts.changed,
        changedSince: opts.changedSince,
        filters: config.filters,
        outputDir,
      }),
      readLastRunState(createLastRunStatePath(outputDir)),
      resolvedTimingsFile ? readDurationHintsFile(resolvedTimingsFile) : Promise.resolve({}),
    ]);
  } catch (err) {
    await closePrelaunchedWeb();
    throw err;
  }
  if (!flowResult.ok) {
    await closePrelaunchedWeb();
    return {
      success: flowResult.success,
      watchRoots: flowResult.watchRoots,
      summary: emptyTestCommandResult(flowResult.success, Date.now() - runStartedAt),
    };
  }
  const { selectedLoadedFlows, selectedFlows, watchRoots, filterSummaries } = flowResult;
  const durationHintsMs: Record<string, number> = {
    ...externalTimingsHints,
    ...extractDurationHints(priorRunState),
  };

  console.log(`Running ${selectedFlows.length} flow(s) on ${platforms.join(", ")}...\n`);

  // 3. Setup platform drivers via runtime builders
  const runtimes: RuntimeHandle[] = [];
  const platformConfigs: PlatformConfig[] = [];
  const cleanupScope = createFinalizerScope();

  // Signal handling for graceful cleanup
  const handleSignal = () => {
    void cleanupScope.close();
    for (const rt of runtimes) {
      try {
        void rt.cleanup();
      } catch {
        /* ignore */
      }
    }
    process.exit(1);
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  try {
    if (config.webServer && !process.env.SPANA_WORKER_PROCESS) {
      const startedServers = await startWebServers(config.webServer, { cwd: configDir });
      cleanupScope.add(() => startedServers.stopAll());
    }

    const appiumConfig = config.execution?.appium ?? {};
    const wantAutoStart =
      executionMode === "appium" && (opts.appiumAutoStart ?? appiumConfig.autoStart ?? false);

    let appiumUrl =
      opts.appiumUrl ?? process.env.SPANA_APPIUM_URL ?? config.execution?.appium?.serverUrl;

    if (wantAutoStart) {
      if (opts.appiumUrl || process.env.SPANA_APPIUM_URL || appiumConfig.serverUrl) {
        console.log(
          "Appium auto-start is enabled; ignoring --appium-url / SPANA_APPIUM_URL / execution.appium.serverUrl.",
        );
      }
      const { startLocalAppium } = await import("../runtime/appium-server.js");
      const started = await startLocalAppium({
        binary: appiumConfig.autoStartBinary,
        extraArgs: appiumConfig.autoStartArgs,
        log: (line) => console.log(line),
      });
      appiumUrl = started.url;
      cleanupScope.add(() => started.stop());
    }

    const shouldReportToProvider =
      !opts.noProviderReporting && appiumConfig.reportToProvider !== false;
    const cloudHelper =
      executionMode === "appium" && appiumUrl
        ? await (
            await import("../cloud/provider.js")
          ).createCloudProviderHelper(appiumUrl, appiumConfig)
        : undefined;
    // Capabilities are resolved per-platform inside the platform loop so that
    // platformCapabilities merging can apply. We pass appiumConfig through.

    if (cloudHelper) {
      cleanupScope.add(() => cloudHelper.cleanup());
    }

    if (opts.parallel || opts.workers || opts.devices) {
      platformConfigs.push(
        ...(await buildParallelPlatformConfigs(
          platforms,
          capWorkersAtFlows(opts, selectedFlows.length),
          config,
          runtimes,
          resolveFromConfig,
          prelaunchedWeb,
        )),
      );
    } else {
      platformConfigs.push(
        ...(await buildSerialPlatformConfigs(
          platforms,
          opts,
          config,
          runtimes,
          executionMode,
          appiumUrl,
          appiumConfig,
          cloudHelper,
          targetDevice,
          resolveFromConfig,
          prelaunchedWeb,
        )),
      );
    }

    // 4. Set up redactor and reporters (before run for real-time streaming)
    const { redactor, reporters } = await setupReporters(
      reporterNames,
      config,
      resolveFromConfig,
      appiumUrl,
      opts,
      filterSummaries,
    );

    // Set flow count for progress display
    const totalFlowCount = selectedFlows.length * platforms.length;
    for (const reporter of reporters) {
      if (reporter.flowCount !== undefined || "flowCount" in reporter) {
        reporter.flowCount = totalFlowCount;
      }
    }

    // Set per-platform flow counts for detailed progress
    const platformCounts: Partial<Record<Platform, number>> = {};
    for (const p of platforms) {
      platformCounts[p] = selectedFlows.length;
    }
    for (const reporter of reporters) {
      if ("platformFlowCounts" in reporter) {
        reporter.platformFlowCounts = platformCounts;
      }
    }

    // Redact sensitive data from a result before it reaches reporters
    type ResultLike = (typeof platformConfigs)[number]["engineConfig"] extends unknown
      ? import("../core/engine.js").TestResult
      : never;
    const redactResult = <T extends ResultLike>(r: T): T => {
      if (!r.error) return r.skipReason ? { ...r, skipReason: redactor.redact(r.skipReason) } : r;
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

    // 5. Run with real-time reporter callbacks (pull indivisible work units from dynamic shared queue if spawned by multi-process pool)
    const remoteQueue = process.env.SPANA_QUEUE_URL
      ? createQueuedFlowClaimer(process.env.SPANA_QUEUE_URL, selectedFlows)
      : undefined;

    const retries = opts.retries ?? config.defaults?.retries ?? 0;
    const retryDelay = config.defaults?.retryDelay ?? 0;
    const onResult = createResultHandler(reporters, redactResult, redactor, opts);
    const result = await orchestrate(selectedFlows, platformConfigs, {
      retries,
      retryDelay,
      bail: opts.bail,
      durationHintsMs: Object.keys(durationHintsMs).length > 0 ? durationHintsMs : undefined,
      claimNextWorkUnit: remoteQueue?.claim,
      releaseWorkUnit: remoteQueue?.release,
      scheduling: config.scheduling,
      parallelPlatforms:
        opts.parallel || config.parallelPlatforms || !!opts.workers || !!opts.devices,
      onFlowStart(name, platform, workerName) {
        for (const reporter of reporters) {
          reporter.onFlowStart?.(name, platform, workerName);
        }
      },
      onResult,
    });

    // 6. Final summary
    const redactedResults = result.results.map(redactResult);
    for (const reporter of reporters) {
      reporter.onRunComplete({
        total: result.results.length,
        passed: result.passed,
        failed: result.failed,
        skipped: result.skipped,
        flaky: result.flaky,
        durationMs: result.totalDurationMs,
        platformDurations: result.platformDurations,
        results: redactedResults,
        platforms,
        bailedOut: result.bailedOut,
        bailLimit: result.bailLimit,
        workerStats: result.workerStats,
      });
    }

    await writeWorkerProcessReport(redactedResults);
    const webPerfOutcome = await finalizeWebPerfProfile(redactedResults, config, outputDir);

    // Write last run state for --last-failed support
    const sourcePathsByFlowName = new Map(
      selectedLoadedFlows.map((loaded) => [loaded.flow.name, loaded.sourcePath]),
    );
    const iterationStatePath = createLastRunStatePath(outputDir);
    try {
      await writeLastRunState(
        iterationStatePath,
        buildLastRunState({
          flowDir,
          platforms,
          results: result.results,
          sourcePathsByFlowName,
        }),
      );
    } catch (error) {
      console.log(
        `Warning: Failed to update last run state at ${iterationStatePath}: ${formatError(error)}`,
      );
    }

    // Worker processes record; the parent, which has every result, writes the map once.
    if (opts.recordImpact && !process.env.SPANA_WORKER_PROCESS) {
      try {
        const { mergeImpactMap } = await import("../core/impact-map.js");
        const mapPath = mergeImpactMap(result.results, sourcePathsByFlowName, process.cwd());
        console.log(`Impact map updated: ${mapPath}`);
      } catch (error) {
        console.log(`Warning: Failed to update the impact map: ${formatError(error)}`);
      }
    }

    if (resolvedWriteTimingsFile) {
      try {
        await writeDurationHintsFile(resolvedWriteTimingsFile, result.results);
      } catch (error) {
        console.log(
          `Warning: Failed to write timings file at ${resolvedWriteTimingsFile}: ${formatError(error)}`,
        );
      }
    }

    // Report to cloud provider if applicable
    if (shouldReportToProvider && appiumUrl) {
      await reportToCloudProvider(runtimes, appiumUrl, result, platforms);
    }

    const overallSuccess = result.failed === 0 && !webPerfOutcome.budgetFailed;
    return {
      success: overallSuccess,
      watchRoots,
      summary: summarizeTestResults(redactedResults, result.totalDurationMs, overallSuccess),
    };
  } finally {
    // 7. Cleanup — always runs in parallel even if orchestration/reporting fails
    await Promise.allSettled(runtimes.map((rt) => rt.cleanup()));
    await cleanupScope.close();
    process.removeListener("SIGINT", handleSignal);
    process.removeListener("SIGTERM", handleSignal);
  }
}

export async function runTestCommandWithResult(
  opts: TestCommandOptions,
): Promise<TestCommandResult> {
  if (!opts.watch) {
    return (await runTestCommandOnce(opts)).summary;
  }

  let lastResult = await runTestCommandOnce({ ...opts, watch: false });
  if (lastResult.watchRoots.length === 0) {
    return lastResult.summary;
  }

  console.log(
    `Watching ${lastResult.watchRoots.length} path(s) for changes. Press Ctrl+C to stop.`,
  );
  const { runWatchLoop } = await import("./watch-mode.js");
  await runWatchLoop({
    roots: lastResult.watchRoots,
    onChange: async (changedPaths) => {
      console.log(`\nChange detected:\n${changedPaths.map((path) => `  ${path}`).join("\n")}\n`);
      lastResult = await runTestCommandOnce({ ...opts, watch: false });
    },
  });

  return lastResult.summary;
}

export async function runTestCommand(opts: TestCommandOptions): Promise<boolean> {
  return (await runTestCommandWithResult(opts)).success;
}
