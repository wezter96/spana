import type { Platform } from "../schemas/selector.js";
import {
  buildDocsUrl,
  createMachineFailure,
  createMachineSuccess,
  printMachinePayload,
} from "../machine.js";
import { configCommandError, normalizeErrorMessage } from "./command-errors.js";
import { isFlowStubPreset, isInitPreset } from "./scaffolds.js";

const args = process.argv.slice(2);
const command = args[0];

function printTestHelp(): void {
  console.log("Usage: spana test [path...] [options]");
  console.log("");
  console.log("Run one or more Spana test flow files or directories.");
  console.log("");
  console.log("Options:");
  console.log(
    "  --platform <list>          Platforms to test (web,android,ios,electron,electrobun)",
  );
  console.log(
    "  --project <name>           Named project(s) from spana.config.ts (comma-separated)",
  );
  console.log("  --tag <list>               Filter flows by tag(s)");
  console.log("  --grep <pattern>           Filter flows matching regex/substring");
  console.log("  --grep-invert <pattern>    Exclude flows matching regex/substring");
  console.log("  --pass-with-no-tests       Exit 0 when no flows match filters");
  console.log(
    "  --reporter <fmt>           console|json|junit|html|allure|github|time-sinks (or custom path)",
  );
  console.log("  --config <path>            Path to spana.config.ts");
  console.log("  --workers <n>              Parallel workers per platform");
  console.log("  --processes <m>            OS worker processes with dynamic queue");
  console.log("  --device <id>              Target a specific device or simulator by ID");
  console.log("  --devices <id1>,<id2>      Select specific devices for parallel execution");
  console.log("  --parallel                 Auto-discover devices and run in parallel");
  console.log("  --retries <n>              Retry failed flows n times");
  console.log("  --bail <n>                 Stop after n failures");
  console.log("  --shard <cur>/<total>      Distribute flows across CI shards");
  console.log("  --browser <name>           chromium|firefox|webkit");
  console.log("  --headed                   Run web browser visibly");
  console.log("  --trace                    Record interactive trace bundle");
  console.log(
    "  --profile                  Profile web app performance (Web Vitals, LoAF, slow APIs) and write perf-report.json",
  );
  console.log("  --quiet, -q                Only print failures and final summary");
  console.log("  --verbose                  Dump full failure diagnostics");
  console.log("  --watch                    Re-run on file changes");
  console.log("  --help, -h                 Show this help message");
}

if (command === "test") {
  if (args.includes("--help") || args.includes("-h")) {
    printTestHelp();
    process.exit(0);
  }
  const platforms: Platform[] = [];
  let tags: string[] | undefined;
  let grep: string | undefined;
  let grepInvert: string | undefined;
  let passWithNoTests = false;
  let reporter: string | undefined;
  let configPath: string | undefined;
  const flowPaths: string[] = [];
  let retries: number | undefined;
  let device: string | undefined;
  let driver: "local" | "appium" | undefined;
  let appiumUrl: string | undefined;
  let appiumAutoStart = false;
  let capsPath: string | undefined;
  let capsJson: string | undefined;
  let noProviderReporting = false;
  let validateConfigOnly = false;
  let shard: { current: number; total: number } | undefined;
  let timingsFile: string | undefined;
  let writeTimingsFile: string | undefined;
  let bail: number | undefined;
  let debugOnFailure = false;
  let quiet = false;
  let parallel = false;
  let workers: number | undefined;
  let processes: number | undefined;
  let browser: "chromium" | "firefox" | "webkit" | undefined;
  let devices: string[] | undefined;
  let verbose = false;
  let lastFailed = false;
  let changed = false;
  let changedSince: string | undefined;
  let strictCache = false;
  let watch = false;
  let updateBaselines = false;
  let jsCoverage = false;
  let recordImpact = false;
  let headed = false;
  let trace = false;
  let profile = false;
  let projects: string[] | undefined;

  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--platform" && args[i + 1]) {
      platforms.push(...(args[++i]!.split(",") as Platform[]));
    } else if (arg === "--tag" && args[i + 1]) {
      tags = args[++i]!.split(",");
    } else if (arg === "--grep" && args[i + 1]) {
      grep = args[++i];
    } else if (arg === "--grep-invert" && args[i + 1]) {
      grepInvert = args[++i];
    } else if (arg === "--pass-with-no-tests") {
      passWithNoTests = true;
    } else if (arg === "--reporter" && args[i + 1]) {
      const nextReporter = args[++i]!;
      reporter = reporter ? `${reporter},${nextReporter}` : nextReporter;
    } else if (arg === "--config" && args[i + 1]) {
      configPath = args[++i];
    } else if (arg === "--retries" && args[i + 1]) {
      retries = parseInt(args[++i]!, 10);
    } else if (arg === "--device" && args[i + 1]) {
      device = args[++i];
    } else if (arg === "--driver" && args[i + 1]) {
      driver = args[++i] as "local" | "appium";
    } else if (arg === "--appium-url" && args[i + 1]) {
      appiumUrl = args[++i];
    } else if (arg === "--appium-auto-start") {
      appiumAutoStart = true;
    } else if (arg === "--caps" && args[i + 1]) {
      capsPath = args[++i];
    } else if (arg === "--caps-json" && args[i + 1]) {
      capsJson = args[++i];
    } else if (arg === "--no-provider-reporting") {
      noProviderReporting = true;
    } else if (arg === "--validate-config") {
      validateConfigOnly = true;
    } else if (arg === "--shard" && args[i + 1]) {
      const [currentText, totalText] = args[++i]!.split("/");
      const current = Number(currentText);
      const total = Number(totalText);
      if (
        !Number.isInteger(current) ||
        !Number.isInteger(total) ||
        current < 1 ||
        total < 1 ||
        current > total
      ) {
        console.log(
          "Invalid --shard format. Use --shard <current>/<total> with 1 <= current <= total.",
        );
        process.exit(1);
      }
      shard = { current, total };
    } else if (arg === "--timings" && args[i + 1]) {
      timingsFile = args[++i];
    } else if (arg === "--write-timings" && args[i + 1]) {
      writeTimingsFile = args[++i];
    } else if (arg === "--bail" && args[i + 1]) {
      bail = Number.parseInt(args[++i]!, 10);
      if (!Number.isInteger(bail) || bail < 1) {
        console.log("Invalid --bail value. Use --bail <n> with n >= 1.");
        process.exit(1);
      }
    } else if (arg === "--debug-on-failure") {
      debugOnFailure = true;
    } else if (arg === "--quiet" || arg === "-q") {
      quiet = true;
    } else if (arg === "--parallel") {
      parallel = true;
    } else if (arg === "--workers" && args[i + 1]) {
      workers = parseInt(args[++i]!, 10);
    } else if (arg === "--processes" && args[i + 1]) {
      processes = parseInt(args[++i]!, 10);
    } else if (arg === "--browser" && args[i + 1]) {
      browser = args[++i] as "chromium" | "firefox" | "webkit";
    } else if (arg === "--devices" && args[i + 1]) {
      devices = args[++i]!.split(",");
    } else if (arg === "--verbose") {
      verbose = true;
    } else if (arg === "--last-failed") {
      lastFailed = true;
    } else if (arg === "--changed") {
      changed = true;
    } else if (arg === "--changed-since" && args[i + 1]) {
      changedSince = args[++i];
    } else if (arg === "--strict-cache") {
      strictCache = true;
    } else if (arg === "--watch") {
      watch = true;
    } else if (arg === "--update-baselines") {
      updateBaselines = true;
    } else if (arg === "--js-coverage") {
      jsCoverage = true;
    } else if (arg === "--record-impact") {
      recordImpact = true;
    } else if (arg === "--headed") {
      headed = true;
    } else if (arg === "--trace") {
      trace = true;
    } else if (arg === "--profile") {
      profile = true;
    } else if (arg === "--project" && args[i + 1]) {
      projects = [...(projects ?? []), ...args[++i]!.split(",")];
    } else if (!arg.startsWith("-")) {
      flowPaths.push(arg);
    }
  }

  const { runTestCommand } = await import("./test-command.js");
  const success = await runTestCommand({
    platforms,
    tags,
    grep,
    grepInvert,
    passWithNoTests,
    reporter,
    configPath,
    flowPath: flowPaths[0],
    flowPaths: flowPaths.length > 0 ? flowPaths : undefined,
    retries,
    device,
    driver,
    appiumUrl,
    appiumAutoStart,
    capsPath,
    capsJson,
    noProviderReporting,
    validateConfigOnly,
    shard,
    timingsFile,
    writeTimingsFile,
    bail,
    debugOnFailure,
    quiet,
    parallel,
    workers,
    processes,
    browser,
    devices,
    verbose,
    lastFailed,
    changed,
    changedSince,
    strictCache,
    watch,
    updateBaselines,
    jsCoverage,
    recordImpact,
    headed,
    trace,
    profile,
    projects,
  });
  process.exit(success ? 0 : 1);
} else if (command === "perf") {
  const sub = args[1] ?? "report";
  let reportPath = ".spana/perf-report.json";
  let asJson = false;
  for (let i = 2; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") asJson = true;
    else if (!a.startsWith("-")) reportPath = a;
  }
  const { readFile } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  const { formatWebPerfConsoleSummary, formatWebPerfFixBrief } =
    await import("../diagnostics/web-perf.js");
  const absPath = resolve(reportPath);
  let raw: string;
  try {
    raw = await readFile(absPath, "utf-8");
  } catch {
    console.error(
      `No performance report found at ${absPath}.\nRun \`npx spana test --profile\` first to generate one.`,
    );
    process.exit(1);
  }
  const report = JSON.parse(raw) as import("../diagnostics/web-perf.js").WebPerfReport;
  if (sub === "fix") {
    if (asJson) {
      console.log(JSON.stringify({ totals: report.totals, issues: report.issues }, null, 2));
    } else {
      console.log(formatWebPerfFixBrief(report));
    }
  } else {
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatWebPerfConsoleSummary(report, absPath));
    }
  }
  process.exit(0);
} else if (command === "list") {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      "Usage: spana list [path...] [--platform <p>] [--tag <t>] [--grep <re>] [--project <name>] [--config <path>] [--json]",
    );
    process.exit(0);
  }
  const platforms: Platform[] = [];
  let tags: string[] | undefined;
  let grep: string | undefined;
  let configPath: string | undefined;
  const flowPaths: string[] = [];
  let projects: string[] | undefined;
  let jsonMode = false;

  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--platform" && args[i + 1]) {
      platforms.push(...(args[++i]!.split(",") as Platform[]));
    } else if (arg === "--tag" && args[i + 1]) {
      tags = args[++i]!.split(",");
    } else if (arg === "--grep" && args[i + 1]) {
      grep = args[++i];
    } else if (arg === "--config" && args[i + 1]) {
      configPath = args[++i];
    } else if (arg === "--project" && args[i + 1]) {
      projects = [...(projects ?? []), ...args[++i]!.split(",")];
    } else if (arg === "--json") {
      jsonMode = true;
    } else if (!arg.startsWith("-")) {
      flowPaths.push(arg);
    }
  }

  const { runTestCommand } = await import("./test-command.js");
  const success = await runTestCommand({
    platforms,
    tags,
    grep,
    configPath,
    flowPath: flowPaths[0],
    flowPaths: flowPaths.length > 0 ? flowPaths : undefined,
    projects,
    listOnly: true,
    json: jsonMode,
  });
  process.exit(success ? 0 : 1);
} else if (command === "report") {
  let outputDir = "./spana-output";
  let noOpen = false;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--output" && args[i + 1]) outputDir = args[++i]!;
    if (args[i] === "--no-open") noOpen = true;
  }
  const { existsSync } = await import("node:fs");
  const { resolve, join } = await import("node:path");
  const reportHtml = resolve(join(outputDir, "report.html"));
  if (!existsSync(reportHtml)) {
    console.log(`No HTML report found at ${reportHtml}. Run \`spana test --reporter html\` first.`);
    process.exit(1);
  }
  console.log(`Report: ${reportHtml}`);
  if (!noOpen) {
    const { spawn } = await import("node:child_process");
    const opener =
      process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const openArgs = process.platform === "win32" ? ["/c", "start", "", reportHtml] : [reportHtml];
    spawn(opener, openArgs, { detached: true, stdio: "ignore" }).unref();
  }
  process.exit(0);
} else if (command === "install") {
  // spana install [headless-shell|chrome|all|obscura] [--with-deps]: Chrome for Testing, no Playwright needed.
  const withDeps = args.includes("--with-deps");
  const which = args.slice(1).find((a) => !a.startsWith("--")) ?? "all";
  if (which === "obscura") {
    const { installObscura } = await import("../drivers/obscura.js");
    try {
      const r = await installObscura({ log: (m) => console.log(m) });
      console.log(
        r.alreadyInstalled
          ? `obscura ${r.version} is already installed: ${r.executablePath}`
          : `obscura ready: ${r.executablePath}`,
      );
      process.exit(0);
    } catch (error) {
      console.log(
        `spana install failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exit(1);
    }
  }
  const kinds = which === "all" ? (["headless-shell", "chrome"] as const) : ([which] as const);
  if (!kinds.every((k) => k === "headless-shell" || k === "chrome")) {
    console.log(
      `Unknown browser "${which}". Use: spana install [headless-shell|chrome|all|obscura] [--with-deps]`,
    );
    process.exit(1);
  }
  const { installBrowser, installLinuxDeps } = await import("../drivers/browser-install.js");
  try {
    if (withDeps)
      installLinuxDeps(kinds as readonly ("headless-shell" | "chrome")[], {
        log: (m) => console.log(m),
      });
    for (const kind of kinds) {
      const r = await installBrowser(kind as "headless-shell" | "chrome", {
        log: (m) => console.log(m),
      });
      console.log(
        r.alreadyInstalled
          ? `${kind} ${r.version} is already installed: ${r.executablePath}`
          : `${kind} ready: ${r.executablePath}`,
      );
    }
    process.exit(0);
  } catch (error) {
    console.log(`spana install failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
} else if (command === "cache") {
  const sub = args[1] ?? "inspect";
  let cacheDir = ".spana/cache";
  let match: string | undefined;
  let jsonMode = false;
  for (let i = 2; i < args.length; i++) {
    if (args[i] === "--dir" && args[i + 1]) cacheDir = args[++i]!;
    if (args[i] === "--match" && args[i + 1]) match = args[++i];
    if (args[i] === "--json") jsonMode = true;
  }
  const { inspectReplayCache, clearReplayCache, formatCacheInspectTable } =
    await import("./cache-command.js");
  if (sub === "clear") {
    const cleared = clearReplayCache(cacheDir, { match });
    if (jsonMode) {
      printMachinePayload(createMachineSuccess("cache", { ...cleared }));
    } else {
      console.log(
        `Removed ${cleared.removedCount} replay cache entry(ies) from ${cleared.cacheDir}.`,
      );
    }
  } else {
    const inspected = inspectReplayCache(cacheDir);
    if (jsonMode) {
      printMachinePayload(createMachineSuccess("cache", { ...inspected }));
    } else {
      console.log(formatCacheInspectTable(inspected));
    }
  }
  process.exit(0);
} else if (command === "explore") {
  let goal: string | undefined;
  let url: string | undefined;
  let outputFile: string | undefined;
  let headed = false;
  let configPath: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--url" && args[i + 1]) url = args[++i];
    else if (arg === "--output" && args[i + 1]) outputFile = args[++i];
    else if (arg === "--headed") headed = true;
    else if (arg === "--config" && args[i + 1]) configPath = args[++i];
    else if (!arg.startsWith("--") && !goal) goal = arg;
  }
  if (!goal) {
    console.log(
      'Usage: spana explore "<goal>" [--url <url>] [--output flows/explored.flow.ts] [--headed]',
    );
    process.exit(1);
  }
  const { loadConfig } = await import("./config-loader.js");
  const { config } = await loadConfig({ configPath, allowMissing: true });
  const { buildWebRuntime } = await import("../runtime/local.js");
  const { createPromiseApp } = await import("../api/app.js");
  const { runExploreSession } = await import("../api/agent-fixture.js");
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const { dirname, resolve } = await import("node:path");

  const mergedConfig = {
    ...config,
    apps: { ...config.apps, web: { ...config.apps?.web, ...(url ? { url } : {}) } },
    execution: {
      ...config.execution,
      web: { ...config.execution?.web, ...(headed ? { headless: false } : {}) },
    },
  };
  const { runtime, engineConfig } = await buildWebRuntime(mergedConfig);
  try {
    const app = createPromiseApp(
      runtime.driver,
      engineConfig.appId,
      engineConfig.coordinatorConfig,
      undefined,
      {
        platform: "web",
      },
    );
    if (url || config.apps?.web?.url) {
      const cfgUrl = config.apps?.web?.url;
      const resolvedUrl =
        url ??
        (typeof cfgUrl === "function" ? cfgUrl({ workerIndex: 0, parallelIndex: 0 }) : cfgUrl!);
      await app.openLink(resolvedUrl);
    }
    const result = await runExploreSession({ goal, app, provider: config.agent });
    if (outputFile) {
      const absOut = resolve(outputFile);
      mkdirSync(dirname(absOut), { recursive: true });
      writeFileSync(absOut, result.flowCode, "utf8");
      console.log(`✓ Wrote explored flow (${result.actions.length} actions) to ${absOut}`);
    } else {
      console.log(result.flowCode);
    }
  } finally {
    await runtime.cleanup();
  }
  process.exit(0);
} else if (command === "hierarchy" || command === "selectors") {
  let platform: Platform = "web";
  let pretty = false;
  let jsonMode = false;
  let configPath: string | undefined;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--platform" && args[i + 1]) platform = args[++i] as Platform;
    if (args[i] === "--pretty") pretty = true;
    if (args[i] === "--json") jsonMode = true;
    if (args[i] === "--config" && args[i + 1]) configPath = args[++i];
  }
  // Load config for baseUrl/packageName/bundleId
  let config: Record<string, any> = {};
  try {
    const { loadConfig } = await import("./config-loader.js");
    config = (await loadConfig({ configPath, allowMissing: true })).config as Record<string, any>;
  } catch (error) {
    const message = normalizeErrorMessage(error);
    if (jsonMode) {
      printMachinePayload(createMachineFailure(command, configCommandError(message)), pretty);
    } else {
      console.log(message);
    }
    process.exit(1);
  }
  const { connect } = await import("../agent/session.js");
  let session: Awaited<ReturnType<typeof connect>> | undefined;

  try {
    session = await connect({
      platform,
      baseUrl: config.apps?.web?.url,
      browser: config.execution?.web?.browser,
      headless: config.execution?.web?.headless,
      storageState: config.execution?.web?.storageState,
      verboseLogging: config.execution?.web?.verboseLogging,
      packageName: config.apps?.android?.packageName,
      bundleId: config.apps?.ios?.bundleId,
    });
  } catch (error) {
    const message = normalizeErrorMessage(error);
    if (jsonMode) {
      printMachinePayload(
        createMachineFailure(command, {
          errorCode: "SESSION_CONNECT_FAILED",
          message,
          suggestedFix: `Make sure the ${platform} target is running and Spana can connect to it before retrying.`,
          docsUrl: buildDocsUrl("/cli/agent-commands"),
        }),
        pretty,
      );
    } else {
      console.log(message);
    }
    process.exit(1);
  }

  try {
    if (command === "hierarchy") {
      const root = await session.hierarchy();
      await session.disconnect();
      if (jsonMode) {
        printMachinePayload(createMachineSuccess(command, { platform, root }), pretty);
      } else {
        console.log(pretty ? JSON.stringify(root, null, 2) : JSON.stringify(root));
      }
    } else {
      const elements = await session.selectors();
      await session.disconnect();
      if (jsonMode) {
        printMachinePayload(createMachineSuccess(command, { platform, elements }), pretty);
      } else {
        console.log(JSON.stringify(elements, null, 2));
      }
    }
  } catch (error) {
    await session.disconnect().catch(() => undefined);
    const message = normalizeErrorMessage(error);
    if (jsonMode) {
      printMachinePayload(
        createMachineFailure(command, {
          errorCode: "SESSION_QUERY_FAILED",
          message,
          suggestedFix: `Make sure the app is on the expected ${platform} screen before rerunning \`spana ${command}\`.`,
          docsUrl: buildDocsUrl("/cli/agent-commands"),
        }),
        pretty,
      );
    } else {
      console.log(message);
    }
    process.exit(1);
  }
} else if (command === "validate") {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: spana validate [path] [--config <path>] [--json]");
    process.exit(0);
  }
  let explicitPath: string | undefined;
  let configPath: string | undefined;
  let jsonMode = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") {
      jsonMode = true;
    } else if (arg === "--config" && args[i + 1]) {
      configPath = args[++i];
    } else if (!arg.startsWith("-")) {
      explicitPath = arg;
    }
  }

  let path = explicitPath ?? "./flows";
  if (!explicitPath) {
    try {
      const { loadConfig } = await import("./config-loader.js");
      const { dirname, resolve } = await import("node:path");
      const loaded = await loadConfig({ configPath, allowMissing: true });
      if (loaded.config.flowDir) {
        const cfgDir = dirname(loaded.configPath ?? resolve("spana.config.ts"));
        path = resolve(cfgDir, loaded.config.flowDir);
      }
    } catch {
      // Fall back to ./flows if config cannot be loaded
    }
  }

  const { discoverFlows } = await import("../core/runner.js");
  const { validateProject, isValidationIssue, summarizeValidationResults } =
    await import("../core/validator.js");
  const results = await validateProject(path);
  const { errorCount, warningCount } = summarizeValidationResults(results);

  let flowCount = 0;
  try {
    flowCount = (await discoverFlows(path)).length;
  } catch {}

  if (jsonMode) {
    printMachinePayload(
      createMachineSuccess("validate", {
        path,
        valid: errorCount === 0,
        flowCount,
        errorCount,
        warningCount,
        issues: results,
      }),
    );
  } else if (errorCount === 0 && warningCount === 0) {
    console.log(`✓ ${flowCount} flow(s) valid`);
  } else {
    for (const result of results) {
      if (isValidationIssue(result)) {
        console.log(`✗ ${result.file}: ${result.error}`);
      } else {
        console.log(`! ${result.file}: ${result.message}`);
      }
    }

    if (errorCount === 0) {
      console.log(`✓ ${flowCount} flow(s) valid with ${warningCount} warning(s)`);
    }
  }

  if (errorCount > 0) {
    process.exit(1);
  }
} else if (command === "validate-config") {
  let configPath: string | undefined;
  let jsonMode = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--config" && args[i + 1]) {
      configPath = args[++i];
    } else if (arg === "--json") {
      jsonMode = true;
    } else if (!arg.startsWith("--")) {
      configPath = arg;
    }
  }
  const { loadConfig } = await import("./config-loader.js");
  try {
    const result = await loadConfig({ configPath });
    if (jsonMode) {
      printMachinePayload(
        createMachineSuccess("validate-config", {
          valid: true,
          configPath: result.configPath,
        }),
      );
    } else {
      console.log(`✓ Config valid (${result.configPath})`);
    }
  } catch (error) {
    const message = normalizeErrorMessage(error);
    if (jsonMode) {
      printMachinePayload(createMachineFailure("validate-config", configCommandError(message)));
    } else {
      console.log(message);
    }
    process.exit(1);
  }
} else if (command === "doctor") {
  const platforms: Platform[] = [];
  let configPath: string | undefined;
  let driver: "local" | "appium" | undefined;
  let appiumUrl: string | undefined;
  let capsPath: string | undefined;
  let capsJson: string | undefined;
  let jsonMode = false;
  let pretty = false;

  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--platform" && args[i + 1]) {
      platforms.push(...(args[++i]!.split(",") as Platform[]));
    } else if (arg === "--config" && args[i + 1]) {
      configPath = args[++i];
    } else if (arg === "--driver" && args[i + 1]) {
      driver = args[++i] as "local" | "appium";
    } else if (arg === "--appium-url" && args[i + 1]) {
      appiumUrl = args[++i];
    } else if (arg === "--caps" && args[i + 1]) {
      capsPath = args[++i];
    } else if (arg === "--caps-json" && args[i + 1]) {
      capsJson = args[++i];
    } else if (arg === "--json") {
      jsonMode = true;
    } else if (arg === "--pretty") {
      pretty = true;
    }
  }

  const { runDoctorCommand } = await import("./doctor-command.js");
  const success = await runDoctorCommand({
    configPath,
    platforms,
    driver,
    appiumUrl,
    capsPath,
    capsJson,
    json: jsonMode,
    pretty,
  });
  process.exit(success ? 0 : 1);
} else if (command === "studio") {
  let port = 4400;
  let open = true;
  let configPath: string | undefined;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--port" && args[i + 1]) port = Number(args[++i]);
    if (args[i] === "--no-open") open = false;
    if (args[i] === "--config" && args[i + 1]) configPath = args[++i];
  }
  let config: Record<string, any> = {};
  try {
    const { loadConfig } = await import("./config-loader.js");
    config = (await loadConfig({ configPath, allowMissing: true })).config as Record<string, any>;
  } catch (error) {
    console.log(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  const { runStudioCommand } = await import("./studio-command.js");
  await runStudioCommand({ port, open, config: config as any });
} else if (command === "init") {
  const force = args.includes("--force");
  let preset: string | undefined;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--preset" && args[i + 1]) {
      preset = args[++i];
    }
  }
  if (preset && !isInitPreset(preset)) {
    console.log(
      `Unknown init preset "${preset}". Use one of: local-web, local-react-native, capacitor-web-first, browserstack, saucelabs.`,
    );
    process.exit(1);
  }
  const { runInitCommand } = await import("./init-command.js");
  const success = await runInitCommand({
    force,
    preset: preset && isInitPreset(preset) ? preset : undefined,
  });
  process.exit(success ? 0 : 1);
} else if (command === "init-flow") {
  let name: string | undefined;
  let outputPath: string | undefined;
  let preset: string | undefined;
  let force = false;
  const platforms: Platform[] = [];
  let tags: string[] | undefined;

  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--platform" && args[i + 1]) {
      platforms.push(...(args[++i]!.split(",") as Platform[]));
    } else if (arg === "--tag" && args[i + 1]) {
      tags = args[++i]!.split(",");
    } else if (arg === "--output" && args[i + 1]) {
      outputPath = args[++i];
    } else if (arg === "--preset" && args[i + 1]) {
      preset = args[++i];
    } else if (arg === "--force") {
      force = true;
    } else if (!arg.startsWith("--") && !name) {
      name = arg;
    }
  }

  if (!name) {
    console.log(
      "Usage: spana init-flow <name> [--platform web,android,ios] [--tag smoke,auth] [--preset blank|smoke|auth] [--output path] [--force]",
    );
    process.exit(1);
  }

  if (preset && !isFlowStubPreset(preset)) {
    console.log(`Unknown flow stub preset "${preset}". Use one of: blank, smoke, auth.`);
    process.exit(1);
  }

  const { runInitFlowCommand } = await import("./init-flow-command.js");
  const success = await runInitFlowCommand({
    name,
    outputPath,
    platforms,
    tags,
    preset: preset && isFlowStubPreset(preset) ? preset : undefined,
    force,
  });
  process.exit(success ? 0 : 1);
} else if (command === "devices") {
  const jsonMode = args.includes("--json");
  const { discoverDevices } = await import("../device/discover.js");
  const devices = discoverDevices(["web", "android", "ios", "electron", "electrobun"]);
  if (jsonMode) {
    printMachinePayload(
      createMachineSuccess("devices", {
        devices,
        count: devices.length,
      }),
    );
  } else if (devices.length === 0) {
    console.log("No devices found.");
  } else {
    for (const d of devices) {
      console.log(
        `  ${d.platform.padEnd(11)} ${d.name.padEnd(36)} ${d.type.padEnd(10)} ${d.state}`,
      );
    }
  }
} else if (command === "daemon") {
  const sub = args[1] && !args[1].startsWith("--") ? args[1] : "status";
  let stateFile: string | undefined;
  let configPath: string | undefined;
  let sweepAllHost = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--state-file" && args[i + 1]) {
      stateFile = args[++i];
    } else if (arg === "--config" && args[i + 1]) {
      configPath = args[++i];
    } else if (arg === "--all") {
      sweepAllHost = true;
    }
  }
  if (!stateFile) {
    try {
      const { loadConfig } = await import("./config-loader.js");
      const { resolve, dirname } = await import("node:path");
      const loaded = await loadConfig({ configPath, allowMissing: true });
      const cfgStateFile = loaded.config.execution?.warmDaemons?.stateFile;
      if (cfgStateFile) {
        const cfgDir = dirname(loaded.configPath ?? resolve("spana.config.ts"));
        stateFile = resolve(cfgDir, cfgStateFile);
      }
    } catch {
      // ignore missing/invalid config when inspecting daemons
    }
  }
  const { listWarmDaemons, stopAllWarmDaemons } = await import("../runtime/daemon-manager.js");
  if (sub === "stop") {
    const count = stopAllWarmDaemons(stateFile, { sweepAllHost });
    console.log(`Stopped ${count} warm daemon(s).`);
  } else {
    const daemons = listWarmDaemons(stateFile);
    if (daemons.length === 0) {
      console.log("No warm daemons registered.");
    } else {
      for (const d of daemons) {
        console.log(
          `  ${d.kind.padEnd(14)} ${d.deviceId.padEnd(36)} ${d.host}:${d.port} (pid=${d.pid ?? "n/a"})`,
        );
      }
    }
  }
} else if (command === "mcp") {
  const { SpanaMcpServer } = await import("../mcp/server.js");
  const server = new SpanaMcpServer();
  await server.runStdio();
} else if (command === "version" || args.includes("--version") || args.includes("-v")) {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, resolve } = await import("node:path");
  let version = "0.0.0";
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ["../../package.json", "../package.json"]) {
    try {
      const pkg = JSON.parse(readFileSync(resolve(here, rel), "utf-8")) as { version?: string };
      if (pkg.version) {
        version = pkg.version;
        break;
      }
    } catch {
      // try next relative path (src/cli vs dist)
    }
  }
  const { buildInfo } = await import("../build-info.js");
  console.log(`spana v${version}${buildInfo.gitSha ? ` (${buildInfo.gitSha.slice(0, 12)})` : ""}`);
} else {
  console.log(
    "spana — One test. Every screen. TypeScript E2E testing for Web, iOS, Android, Electron & Electrobun",
  );
  console.log("");
  console.log("Commands:");
  console.log("  spana test [path]              Run test flows");
  console.log(
    "  spana list [path]              List matching test flows without launching devices",
  );
  console.log("  spana report                   Open the latest HTML report");
  console.log(
    "  spana cache [inspect|clear]    Inspect or clear verified replay cache (.spana/cache)",
  );
  console.log(
    "  spana explore <goal>           Autonomously explore and emit a verified .flow.ts file",
  );
  console.log("  spana mcp                      Start stdio MCP server for coding agents");
  console.log("  spana hierarchy --platform <p> Dump element hierarchy as JSON");
  console.log("  spana selectors --platform <p> List actionable elements with suggested selectors");
  console.log("  spana validate [path]          Validate flow files without device connection");
  console.log("  spana validate-config [path]   Validate spana.config.ts without running flows");
  console.log("  spana doctor                   Check environment readiness before running tests");
  console.log(
    "  spana install [headless-shell|chrome|all] [--with-deps]  Download Chrome for Testing (no Playwright needed; --with-deps adds Linux libraries)",
  );
  console.log(
    '  spana install obscura          Download the obscura light engine (pinned, checksum-checked) for engine: "obscura"',
  );
  console.log("  spana studio                   Launch Spana Studio UI");
  console.log("  spana init                     Initialize a new spana project");
  console.log("  spana init-flow <name>         Generate a starter .flow.ts file");
  console.log("  spana devices                  List connected devices across platforms");
  console.log("  spana daemon [status|stop]     Inspect or stop warm WDA/UiAutomator2 daemons");
  console.log("  spana version                  Show version");
  console.log("");
  console.log("Options:");
  console.log(
    "  --platform web,android,ios,electron,electrobun  Platforms to test (default: spana.config.ts or web)",
  );
  console.log("  --tag smoke,auth           Filter by tags");
  console.log("  --grep login               Filter by name pattern");
  console.log(
    "  --reporter console|json|junit|html|allure|github|time-sinks Reporter format (default: console)",
  );
  console.log("  --retries <n>              Retry failed flows n times (flake detection)");
  console.log("  --shard <current>/<total>  Distribute flows across CI jobs (LPT balanced)");
  console.log("  --timings <path>           Timings JSON file or directory for balanced sharding");
  console.log("  --write-timings <path>     Write/merge portable flow timings JSON after run");
  console.log("  --bail <n>                 Abort after N failures");
  console.log("  --debug-on-failure         Open an interactive REPL on the first failed flow");
  console.log("  --last-failed              Rerun only flows that failed in the last Spana run");
  console.log("  --changed                  Run only changed flow files from git");
  console.log("  --changed-since <ref>      Run configured CI test filters against git base ref");
  console.log("  --strict-cache             Fail on replay cache mismatch without calling an LLM");
  console.log("  --watch                    Rerun automatically when flow/config files change");
  console.log("  --quiet, -q                Only show failures and final summary");
  console.log("  --device <id>              Target a specific device by ID");
  console.log("  --parallel                 Auto-discover devices and run in parallel");
  console.log("  --workers <n>              Max parallel workers per platform");
  console.log(
    "  --processes <m>            OS worker processes sharing a dynamic longest-first queue",
  );
  console.log("  --browser <name>           Web browser target: chromium|firefox|webkit");
  console.log("  --js-coverage              Save JavaScript coverage for Chromium web flows");
  console.log(
    "  --record-impact            Record which app sources each flow runs (.spana/impact-map.json) for coverageImpactFilter",
  );
  console.log("  --devices <id1>,<id2>      Select specific devices for parallel execution");
  console.log("  --verbose                  Dump detailed failure diagnostics and hierarchy");
  console.log(
    "  --json                     Emit versioned machine-readable output where supported",
  );
  console.log("  --validate-config          Validate config and exit");
  console.log("  --config path              Config file path");
  console.log("  --pretty                   Pretty-print JSON output (hierarchy/selectors)");
  console.log("  --port <number>            Studio port (default: 4400)");
  console.log("  --no-open                  Don't open browser (studio command)");
  console.log("  --preset <name>            Use a preset for init/init-flow");
  console.log("  --output <path>            Output path for init-flow");
  console.log("  --force                    Overwrite existing files (init/init-flow)");
}
