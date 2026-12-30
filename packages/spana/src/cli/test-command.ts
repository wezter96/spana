import { ifDefined } from "../core/compact.js";
import { normalizeErrorMessage } from "./command-errors.js";
import {
  loadWebLauncher,
  speculativelyPrelaunchWebBrowser,
  willPrelaunchLocalWeb,
} from "../runtime/web-prelaunch.js";
import type { ProvConfig } from "../schemas/config.js";
import {
  emptyTestCommandResult,
  resolveEffectivePlatforms,
  resolveExecutionContext,
  resolveOptionsWithDefaultWorkers,
  resolveProcessPool,
  validateOptions,
  type RunTestCommandOnceResult,
  type TestCommandOptions,
  type TestCommandResult,
} from "./test-command-types.js";

export type { TestCommandOptions, TestCommandResult };

/** Start the browser before the runner loads, when it is already certain that this process uses it. */
async function prelaunchEarly(opts: TestCommandOptions, config: ProvConfig, executionMode: string) {
  if (opts.listOnly || opts.shard?.planOnly || opts.device) return undefined;
  if (config.execution?.ftlc?.browsers && config.execution.ftlc.browsers > 1) return undefined;
  if (resolveProcessPool(opts, config)) return undefined;
  const platforms = resolveEffectivePlatforms(opts.platforms, config.platforms);
  if (!willPrelaunchLocalWeb(config, executionMode, platforms)) return undefined;
  await loadWebLauncher(config);
  return speculativelyPrelaunchWebBrowser(config);
}

let watchReloadCounter = 0;

async function runTestCommandOnce(
  opts: TestCommandOptions,
  internal?: { watchRerun?: boolean },
): Promise<RunTestCommandOnceResult> {
  // app.snapshot state lives for one run; watch mode keeps the process between runs.
  const { stateSnapshots } = await import("../api/state-snapshot.js");
  stateSnapshots.clear();
  let stepReloadKey: string | undefined;
  if (internal?.watchRerun) {
    const { globalRegistry } = await import("../gherkin/registry.js");
    globalRegistry.clear();
    stepReloadKey = `watch-${Date.now()}-${++watchReloadCounter}`;
  }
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

  const ctxResult = await resolveExecutionContext(opts);
  if (!ctxResult.ok) {
    return {
      success: ctxResult.success,
      watchRoots: [],
      summary: emptyTestCommandResult(ctxResult.success, Date.now() - runStartedAt),
    };
  }
  const { config, configPath, configDir, executionMode, resolveFromConfig } = ctxResult.context;
  const resolvedOpts = resolveOptionsWithDefaultWorkers(opts, config, executionMode);

  if (config.projects && config.projects.length > 0 && !resolvedOpts.listOnly) {
    const { runProjectsPlan } = await import("./test-command-projects.js");
    return runProjectsPlan({
      opts: resolvedOpts,
      config,
      ...ifDefined(configPath, (value) => ({ configPath: value })),
      configDir,
      executionMode,
      resolveFromConfig,
      runStartedAt,
      ...ifDefined(stepReloadKey, (value) => ({ stepReloadKey: value })),
    });
  }

  const prelaunchedWeb = await prelaunchEarly(resolvedOpts, config, executionMode);
  const { runStandardFlowExecution } = await import("./test-command-run.js");
  return runStandardFlowExecution({
    prelaunchedWeb,
    opts: resolvedOpts,
    config,
    configPath,
    configDir,
    executionMode,
    resolveFromConfig,
    runStartedAt,
    ...ifDefined(stepReloadKey, (value) => ({ stepReloadKey: value })),
  });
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
      try {
        lastResult = await runTestCommandOnce({ ...opts, watch: false }, { watchRerun: true });
      } catch (error) {
        console.log(`Watch rerun failed: ${normalizeErrorMessage(error)}`);
      }
    },
  });

  return lastResult.summary;
}

export async function runTestCommand(opts: TestCommandOptions): Promise<boolean> {
  return (await runTestCommandWithResult(opts)).success;
}
