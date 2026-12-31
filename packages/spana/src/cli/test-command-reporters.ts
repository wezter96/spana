import { ifDefined } from "../core/compact.js";
import { Predicate } from "effect";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { TestResult } from "../core/engine.js";
import { notifySafely } from "../core/result-invariant.js";
import { isRecord } from "../core/type-guards.js";
import { analyzeWebPerfSnapshots, formatWebPerfConsoleSummary } from "../diagnostics/web-perf.js";
import { formatError } from "../errors.js";
import { createAllureReporter } from "../report/allure.js";
import { createConsoleReporter } from "../report/console.js";
import { collectDiagnosticSections } from "../report/failure-diagnostics.js";
import { createGitHubPrReporter } from "../report/github-pr.js";
import { createHtmlReporter } from "../report/html.js";
import { createJsonReporter } from "../report/json.js";
import { createJUnitReporter } from "../report/junit.js";
import { createRedactor, registerUrlSecrets } from "../report/redact.js";
import { createTimeSinksReporter } from "../report/time-sinks.js";
import type { FlowResult, Reporter } from "../report/types.js";
import { isPlaywrightCoreAvailable, resolveWebEngine } from "../runtime/web-prelaunch.js";
import type { ProvConfig } from "../schemas/config.js";
import type { Platform } from "../schemas/selector.js";
import type { TestCommandOptions, TextRedactor } from "./test-command-types.js";

const BUILTIN_REPORTERS = new Set([
  "console",
  "json",
  "junit",
  "html",
  "allure",
  "github",
  "time-sinks",
]);

function isReporterObject(value: unknown): value is Reporter {
  return (
    typeof value === "object" &&
    value !== null &&
    "onRunComplete" in value &&
    typeof value.onRunComplete === "function"
  );
}

/**
 * Load a custom reporter from a module path.
 * The module must have a default export that is either a Reporter object
 * or a factory function (options: { outputDir: string }) => Reporter.
 */
type CustomReporterFactory = (options: { outputDir: string }) => unknown;

function isCustomReporterFactory(value: unknown): value is CustomReporterFactory {
  return typeof value === "function";
}

export async function loadCustomReporter(
  modulePath: string,
  configDir: string,
  outputDir = configDir,
): Promise<Reporter> {
  const resolvedPath = modulePath.startsWith(".") ? resolve(configDir, modulePath) : modulePath;

  let loadedModule: unknown;
  try {
    const customReporterModule: unknown = await import(resolvedPath);
    loadedModule = customReporterModule;
  } catch (err) {
    throw new Error(
      `Failed to load custom reporter from "${modulePath}" (resolved: ${resolvedPath}): ${formatError(err)}`,
      { cause: err },
    );
  }

  if (!isRecord(loadedModule) || !("default" in loadedModule)) {
    throw new Error(
      `Custom reporter "${modulePath}" has no default export. Export a Reporter object or a (options) => Reporter factory function.`,
    );
  }
  const exported: unknown = loadedModule["default"];

  if (isCustomReporterFactory(exported)) {
    let created: unknown;
    try {
      created = exported({ outputDir });
    } catch (err) {
      throw new Error(`Custom reporter "${modulePath}" factory threw: ${formatError(err)}`, {
        cause: err,
      });
    }
    if (isReporterObject(created)) {
      return created;
    }
    throw new Error(
      `Custom reporter "${modulePath}" factory must return a Reporter object with onRunComplete().`,
    );
  }

  if (isReporterObject(exported)) {
    return exported;
  }

  throw new Error(
    `Custom reporter "${modulePath}" default export must be a Reporter object or factory function, got ${typeof exported}.`,
  );
}

function shouldWarnDirectCdp(
  config: ProvConfig,
  effectiveEngine: string,
  quiet: boolean | undefined,
): boolean {
  return (
    effectiveEngine === "cdp" &&
    !config.execution?.web?.engine &&
    !config.projects?.some((p) => p.use?.engine) &&
    isPlaywrightCoreAvailable() &&
    !quiet
  );
}

function resolveConsoleWebEngine(
  config: ProvConfig,
  quiet: boolean | undefined,
): ReturnType<typeof resolveWebEngine> | "obscura" | "blood-browser" {
  let effectiveWebEngine: ReturnType<typeof resolveWebEngine> | "obscura" | "blood-browser" =
    resolveWebEngine(config);
  const firstProjEngine = config.projects?.find((p) => p.use?.engine)?.use?.engine;
  if (!config.execution?.web?.engine && firstProjEngine) {
    effectiveWebEngine = resolveWebEngine({
      ...config,
      execution: {
        ...config.execution,
        web: { ...config.execution?.web, engine: firstProjEngine },
      },
    });
  }
  if (shouldWarnDirectCdp(config, effectiveWebEngine, quiet)) {
    process.stderr.write(
      'spana: web flows run on Direct CDP (the default since 0.22, also with playwright-core installed). Set execution.web.engine: "playwright" for the Playwright engine.\n',
    );
  }
  const rawEngine = config.execution?.web?.engine ?? firstProjEngine;
  if (rawEngine === "obscura" || rawEngine === "blood-browser") return rawEngine;
  return effectiveWebEngine;
}

interface BuiltinReporterDeps {
  config: ProvConfig;
  opts: Pick<TestCommandOptions, "quiet" | "cwd">;
  resolvedOutputDir: string;
  filterSummaries: string[];
}

function createBuiltinReporter(
  reporterKind: string,
  reporterTarget: string | undefined,
  deps: BuiltinReporterDeps,
): Reporter {
  const workDir = deps.opts.cwd ? resolve(deps.opts.cwd) : process.cwd();
  const targetOrOutput = reporterTarget ? resolve(workDir, reporterTarget) : deps.resolvedOutputDir;
  const factories: Record<string, () => Reporter> = {
    json: () => createJsonReporter(reporterTarget ? resolve(workDir, reporterTarget) : undefined),
    junit: () => createJUnitReporter(targetOrOutput),
    html: () => createHtmlReporter(targetOrOutput),
    allure: () => createAllureReporter(),
    "time-sinks": () => {
      const target = reporterTarget
        ? resolve(workDir, reporterTarget)
        : resolve(deps.resolvedOutputDir, "time-sinks.json");
      return createTimeSinksReporter(target);
    },
    github: () =>
      createGitHubPrReporter({
        outputDir: deps.resolvedOutputDir,
        filterSummaries: deps.filterSummaries,
      }),
  };
  const factory = factories[reporterKind];
  if (factory) return factory();
  const effectiveWebEngine = resolveConsoleWebEngine(deps.config, deps.opts.quiet);
  return createConsoleReporter({
    ...ifDefined(deps.opts.quiet, (defined) => ({ quiet: defined })),
    webEngine: effectiveWebEngine,
  });
}

async function loadSingleReporter(
  trimmed: string,
  resolveFromConfig: (p: string) => string,
  deps: BuiltinReporterDeps,
): Promise<Reporter> {
  // Support `json:<file>` (e.g. `--reporter json:reports/out.json`) and `junit:<file>`
  const colonIdx = trimmed.indexOf(":");
  const reporterKind = colonIdx > 0 ? trimmed.slice(0, colonIdx) : trimmed;
  const reporterTarget = colonIdx > 0 ? trimmed.slice(colonIdx + 1) : undefined;
  if (reporterTarget === "") {
    throw new Error(`Reporter "${trimmed}" has an empty output target after ':'.`);
  }

  if (BUILTIN_REPORTERS.has(reporterKind)) {
    return createBuiltinReporter(reporterKind, reporterTarget, deps);
  }

  const configDir = resolve(resolveFromConfig("."));
  try {
    return await loadCustomReporter(trimmed, configDir, deps.resolvedOutputDir);
  } catch (err) {
    console.log(Predicate.isError(err) ? err.message : String(err));
    throw err;
  }
}

export async function setupReporters(
  reporterNames: string,
  config: ProvConfig,
  resolveFromConfig: (p: string) => string,
  appiumUrl: string | undefined,
  opts: Pick<TestCommandOptions, "quiet" | "cwd">,
  filterSummaries: string[] = [],
) {
  const redactor = createRedactor();
  if (appiumUrl) registerUrlSecrets(redactor, appiumUrl);

  const resolvedOutputDir = config.artifacts?.outputDir ?? resolveFromConfig("./spana-output");
  const trimmedNames = reporterNames
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  const deps: BuiltinReporterDeps = {
    config,
    opts,
    resolvedOutputDir,
    filterSummaries,
  };

  const reporters = await Promise.all(
    trimmedNames.map((trimmed) => loadSingleReporter(trimmed, resolveFromConfig, deps)),
  );
  return { redactor, reporters };
}

function logDiagnosticSections(
  attachments: TestResult["attachments"],
  redactor: TextRedactor,
): void {
  for (const section of collectDiagnosticSections(attachments, { verbose: true })) {
    console.log(`  ${section.title}: ${redactor.redact(section.path)}`);
    console.log(
      section.body
        .split("\n")
        .map((line) => `    ${redactor.redact(line)}`)
        .join("\n"),
    );
  }
}

function logVerboseFailure(redacted: TestResult, redactor: TextRedactor): void {
  const err = redacted.error;
  if (!err) return;
  console.log(`\n[verbose] Failure details for "${redacted.name}" on ${redacted.platform}:`);
  console.log(`  Category: ${err.category}`);
  console.log(`  Message: ${err.message}`);
  if (err.suggestion) {
    console.log(`  Suggestion: ${err.suggestion}`);
  }
  logDiagnosticSections(redacted.attachments, redactor);
  if (err.stack) {
    const indentedStack = err.stack
      .split("\n")
      .map((line) => `    ${line}`)
      .join("\n");
    console.log(`  Stack:\n${indentedStack}`);
  }
}

function reportOneResult(
  reporter: Reporter,
  redacted: TestResult,
  redactor: TextRedactor,
  verbose: boolean | undefined,
): void {
  if (redacted.status === "passed") {
    reporter.onFlowPass?.(redacted);
    return;
  }
  if (redacted.status === "skipped") {
    reporter.onFlowSkip?.(redacted);
    return;
  }
  if (redacted.status === "failed") {
    reporter.onFlowFail?.(redacted);
    if (verbose) {
      logVerboseFailure(redacted, redactor);
    }
  }
}

export function createResultHandler(
  reporters: Reporter[],
  redactResult: <T extends TestResult>(r: T) => T,
  redactor: TextRedactor,
  opts: { verbose?: boolean },
): (r: TestResult) => void {
  return (r) => {
    const redacted = redactResult(r);
    for (const reporter of reporters) {
      notifySafely("a reporter", () => reportOneResult(reporter, redacted, redactor, opts.verbose));
    }
  };
}

export function configureReporterFlowCounts(
  reporters: Reporter[],
  platforms: Platform[],
  selectedFlowCount: number,
): void {
  const totalFlowCount = selectedFlowCount * platforms.length;
  const platformCounts: Partial<Record<Platform, number>> = {};
  for (const p of platforms) {
    platformCounts[p] = selectedFlowCount;
  }
  for (const reporter of reporters) {
    if (reporter.flowCount !== undefined || "flowCount" in reporter) {
      reporter.flowCount = totalFlowCount;
    }
    if ("platformFlowCounts" in reporter) {
      reporter.platformFlowCounts = { ...platformCounts };
    }
  }
}

export async function finalizeWebPerfProfile(
  results: Array<FlowResult>,
  config: ProvConfig,
  outputDir: string,
): Promise<{ budgetFailed: boolean }> {
  if (!config.profiling?.enabled && !config.execution?.web?.profiling) {
    return { budgetFailed: false };
  }
  const snapshots: Array<NonNullable<FlowResult["webPerf"]>> = [];
  for (const r of results) {
    if (r.webPerf) snapshots.push(r.webPerf);
  }
  if (snapshots.length === 0) return { budgetFailed: false };

  const report = analyzeWebPerfSnapshots(snapshots, config.profiling?.budgets);
  const reportPath = config.profiling?.outputPath
    ? resolve(config.profiling.outputPath)
    : resolve(outputDir, "perf-report.json");
  await mkdir(dirname(reportPath), { recursive: true });
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8");
  console.log(formatWebPerfConsoleSummary(report, reportPath));
  return { budgetFailed: Boolean(config.profiling?.failOnBudget && !report.totals.passed) };
}
