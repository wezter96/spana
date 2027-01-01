import { Predicate } from "effect";
import { ifDefined, optionalItems } from "../core/compact.js";
import type { Platform } from "../schemas/selector.js";
import type { ProvConfig } from "../schemas/config.js";
import type { WebPerfReport } from "../diagnostics/web-perf.js";
import { isRecord } from "../core/type-guards.js";
import {
  buildDocsUrl,
  createMachineFailure,
  createMachineSuccess,
  printMachinePayload,
} from "../machine.js";
import { configCommandError, normalizeErrorMessage } from "./command-errors.js";
import { isFlowStubPreset, isInitPreset } from "./scaffolds.js";
import { readReplayCacheFlag, type ReplayCacheFlags } from "./replay-cache-flags.js";
import { parseNumericCliOption } from "./test-command-types.js";

const args = process.argv.slice(2);
const command = args[0] === "test" && args.includes("--ui") ? "ui" : args[0];

function parsePlatform(value: string): Platform | undefined {
  switch (value) {
    case "android":
    case "ios":
    case "harmonyos":
    case "web":
    case "electron":
    case "electrobun":
    case "macos":
    case "windows":
    case "linux":
    case "wasm":
    case "tvos":
    case "android-tv":
      return value;
    default:
      return undefined;
  }
}

function parsePlatforms(csv: string): Platform[] {
  const out: Platform[] = [];
  for (const part of csv.split(",")) {
    const parsed = parsePlatform(part);
    if (parsed) out.push(parsed);
  }
  return out;
}

function parseDriverKind(value: string): "local" | "appium" | undefined {
  return value === "local" || value === "appium" ? value : undefined;
}

function parseBrowserKind(value: string): "chromium" | "firefox" | "webkit" | "safari" | undefined {
  return value === "chromium" || value === "firefox" || value === "webkit" || value === "safari"
    ? value
    : undefined;
}

function isWebPerfReport(value: unknown): value is WebPerfReport {
  return (
    isRecord(value) &&
    typeof value["generatedAt"] === "string" &&
    isRecord(value["budgets"]) &&
    isRecord(value["totals"]) &&
    Array.isArray(value["routes"]) &&
    Array.isArray(value["issues"]) &&
    Array.isArray(value["snapshots"])
  );
}

function printTestHelp(): void {
  console.log("Usage: spana test [path...] [options]");
  console.log("");
  console.log("Run one or more Spana test flow files or directories.");
  console.log("");
  console.log("Options:");
  console.log(
    "  --platform <list>          Platforms to test (web,android,ios,linux,wasm,electron,electrobun,macos,windows,tvos,android-tv)",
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
  console.log("  --max-contexts-per-browser <n>  Web worker contexts in one browser process");
  console.log(
    "  --virtual-clock            Run pages on app.clock; waitForIdle() skips their timers",
  );
  console.log("  --device <id>              Target a specific device or simulator by ID");
  console.log("  --devices <id1>,<id2>      Select specific devices for parallel execution");
  console.log("  --parallel                 Auto-discover devices and run in parallel");
  console.log("  --retries <n>              Retry failed flows n times");
  console.log("  --bail <n>                 Stop after n failures");
  console.log("  --shard <cur>/<total>      Distribute flows across CI shards");
  console.log("  --shard-weights <w1,w2>    Relative machine speeds in shard order");
  console.log("  --shard-plan               Print the plan ID and shard sizes without executing");
  console.log("  --shard-plan-id <id>       Require a matching shard plan");
  console.log("  --browser <name>           chromium|firefox|webkit");
  console.log("  --headed                   Run web browser visibly");
  console.log("  --trace                    Record interactive trace bundle");
  console.log(
    "  --filmstrip                Capture every-step frames (actions + assertions) & write filmstrip.html",
  );
  console.log(
    "  --profile                  Profile web app performance (Web Vitals, LoAF, slow APIs) and write perf-report.json",
  );
  console.log(
    "  --result-cache             Replay unchanged passing flows from content-addressed cache",
  );
  console.log("  --no-result-cache          Bypass content-addressed flow result cache");
  console.log(
    "  --ftlc                     Require native FTLC/C++23 runner for compiled batch flows",
  );
  console.log("  --no-ftlc                  Disable native FTLC runner and force the JS/TS runner");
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
  let shardWeights: number[] | undefined;
  let shardPlanOnly = false;
  let shardPlanId: string | undefined;
  let timingsFile: string | undefined;
  let writeTimingsFile: string | undefined;
  let bail: number | undefined;
  let debugOnFailure = false;
  let quiet = false;
  let parallel = false;
  let workers: number | undefined;
  let processes: number | undefined;
  let maxContextsPerBrowser: number | undefined;
  let virtualClock = false;
  let browser: "chromium" | "firefox" | "webkit" | "safari" | undefined;
  let devices: string[] | undefined;
  let verbose = false;
  let lastFailed = false;
  let changed = false;
  let changedSince: string | undefined;
  const replayCacheFlags: ReplayCacheFlags = {};
  let watch = false;
  let updateBaselines = false;
  let jsCoverage = false;
  let recordImpact = false;
  let headed = false;
  let trace = false;
  let filmstrip = false;
  let profile = false;
  let resultCache: boolean | undefined;
  let ftlc: boolean | undefined;
  let projects: string[] | undefined;

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    const next = args[i + 1];
    const replayArgs = readReplayCacheFlag(arg, next, replayCacheFlags);
    if (replayArgs > 0) {
      i += replayArgs - 1;
    } else if (arg === "--platform" && next) {
      platforms.push(...parsePlatforms(next));
      i++;
    } else if (arg === "--tag" && next) {
      tags = next.split(",");
      i++;
    } else if (arg === "--grep" && next) {
      grep = next;
      i++;
    } else if (arg === "--grep-invert" && next) {
      grepInvert = next;
      i++;
    } else if (arg === "--pass-with-no-tests") {
      passWithNoTests = true;
    } else if (arg === "--reporter" && next) {
      reporter = reporter ? `${reporter},${next}` : next;
      i++;
    } else if (arg === "--config" && next) {
      configPath = next;
      i++;
    } else if (arg === "--retries" && next) {
      retries = parseNumericCliOption(next);
      i++;
    } else if (arg === "--device" && next) {
      device = next;
      i++;
    } else if (arg === "--driver" && next) {
      driver = parseDriverKind(next);
      i++;
    } else if (arg === "--appium-url" && next) {
      appiumUrl = next;
      i++;
    } else if (arg === "--appium-auto-start") {
      appiumAutoStart = true;
    } else if (arg === "--caps" && next) {
      capsPath = next;
      i++;
    } else if (arg === "--caps-json" && next !== undefined) {
      capsJson = next;
      i++;
    } else if (arg === "--no-provider-reporting") {
      noProviderReporting = true;
    } else if (arg === "--validate-config") {
      validateConfigOnly = true;
    } else if (arg === "--shard" && next) {
      const [currentText, totalText] = next.split("/");
      i++;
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
    } else if (arg === "--shard-plan") {
      shardPlanOnly = true;
    } else if (arg === "--shard-weights" || arg === "--shard-plan-id") {
      if (!next || next.startsWith("-")) {
        console.error(`Missing value for ${arg}`);
        process.exit(1);
      }
      if (arg === "--shard-weights") shardWeights = next.split(",").map(Number);
      else shardPlanId = next;
      i++;
    } else if (arg === "--timings" && next) {
      timingsFile = next;
      i++;
    } else if (arg === "--write-timings" && next) {
      writeTimingsFile = next;
      i++;
    } else if (arg === "--bail" && next) {
      bail = parseNumericCliOption(next);
      i++;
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
    } else if (arg === "--workers" && next) {
      workers = parseNumericCliOption(next);
      i++;
    } else if (arg === "--processes" && next) {
      processes = parseNumericCliOption(next);
      i++;
    } else if (arg === "--max-contexts-per-browser" && next) {
      maxContextsPerBrowser = Number(next);
      i++;
    } else if (arg === "--virtual-clock") {
      virtualClock = true;
    } else if (arg === "--browser" && next) {
      browser = parseBrowserKind(next);
      i++;
    } else if (arg === "--devices" && next) {
      devices = next.split(",");
      i++;
    } else if (arg === "--verbose") {
      verbose = true;
    } else if (arg === "--last-failed") {
      lastFailed = true;
    } else if (arg === "--changed") {
      changed = true;
    } else if (arg === "--changed-since" && next) {
      changedSince = next;
      i++;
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
    } else if (arg === "--filmstrip" || arg === "--step-frames") {
      filmstrip = true;
    } else if (arg === "--profile") {
      profile = true;
    } else if (arg === "--result-cache") {
      resultCache = true;
    } else if (arg === "--no-result-cache") {
      resultCache = false;
    } else if (arg === "--ftlc") {
      ftlc = true;
    } else if (arg === "--no-ftlc") {
      ftlc = false;
    } else if (arg === "--project" && next) {
      projects = [...optionalItems(projects), ...next.split(",")];
      i++;
    } else if (!arg.startsWith("-")) {
      flowPaths.push(arg);
    }
  }

  if (!shard && (shardWeights || shardPlanId || shardPlanOnly)) {
    console.error("Shard planning options require --shard.");
    process.exit(1);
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
    shard: shard
      ? {
          ...shard,
          ...ifDefined(shardWeights, (weights) => ({ weights })),
          ...ifDefined(shardPlanId, (planId) => ({ planId })),
          planOnly: shardPlanOnly,
        }
      : undefined,
    timingsFile,
    writeTimingsFile,
    bail,
    debugOnFailure,
    quiet,
    parallel,
    workers,
    processes,
    maxContextsPerBrowser,
    virtualClock,
    browser,
    devices,
    verbose,
    lastFailed,
    changed,
    changedSince,
    ...replayCacheFlags,
    watch,
    updateBaselines,
    jsCoverage,
    recordImpact,
    headed,
    trace,
    filmstrip,
    profile,
    ...(resultCache !== undefined ? { resultCache } : {}),
    ...(ftlc !== undefined ? { ftlc } : {}),
    projects,
  });
  process.exit(success ? 0 : 1);
} else if (command === "perf") {
  const sub = args[1] ?? "report";
  let reportPath = ".spana/perf-report.json";
  let asJson = false;
  for (let i = 2; i < args.length; i++) {
    const a = args[i];
    if (a === undefined) continue;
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
  const parsedReport: unknown = JSON.parse(raw);
  if (!isWebPerfReport(parsedReport)) {
    console.error(`Invalid performance report format at ${absPath}.`);
    process.exit(1);
  }
  const report = parsedReport;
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
    const arg = args[i];
    if (arg === undefined) continue;
    const next = args[i + 1];
    if (arg === "--platform" && next) {
      platforms.push(...parsePlatforms(next));
      i++;
    } else if (arg === "--tag" && next) {
      tags = next.split(",");
      i++;
    } else if (arg === "--grep" && next) {
      grep = next;
      i++;
    } else if (arg === "--config" && next) {
      configPath = next;
      i++;
    } else if (arg === "--project" && next) {
      projects = [...optionalItems(projects), ...next.split(",")];
      i++;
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
    const next = args[i + 1];
    if (args[i] === "--output" && next) {
      outputDir = next;
      i++;
    }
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
    const openerByPlatform: Record<string, string> = { darwin: "open", win32: "cmd" };
    const opener = openerByPlatform[process.platform] ?? "xdg-open";
    const openArgs = process.platform === "win32" ? ["/c", "start", "", reportHtml] : [reportHtml];
    spawn(opener, openArgs, { detached: true, stdio: "ignore" }).unref();
  }
  process.exit(0);
} else if (command === "install") {
  // spana install [headless-shell|chrome|all|obscura|blood-browser|ftlc] [--with-deps]
  const withDeps = args.includes("--with-deps");
  const which = args.slice(1).find((a) => !a.startsWith("--")) ?? "all";
  if (which === "ftlc") {
    const { installFtlc } = await import("../core/ftlc-installer.js");
    try {
      const r = await installFtlc({ log: (m) => console.log(m) });
      console.log(
        r.alreadyInstalled
          ? `spana-ftlc ${r.version} is already installed: ${r.executablePath}`
          : `spana-ftlc ready (${r.compiler}): ${r.executablePath}`,
      );
      process.exit(0);
    } catch (error) {
      console.log(
        `spana install failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exit(1);
    }
  }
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
  if (which === "blood-browser") {
    const { installBloodBrowser } = await import("../drivers/blood-browser.js");
    try {
      const r = await installBloodBrowser({ log: (m) => console.log(m) });
      console.log(
        r.alreadyInstalled
          ? `blood-browser ${r.version} is already installed: ${r.executablePath}`
          : `blood-browser ready: ${r.executablePath}`,
      );
      process.exit(0);
    } catch (error) {
      console.log(
        `spana install failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exit(1);
    }
  }
  const kinds: readonly ("headless-shell" | "chrome")[] =
    which === "all"
      ? ["headless-shell", "chrome"]
      : which === "headless-shell" || which === "chrome"
        ? [which]
        : [];
  if (kinds.length === 0) {
    console.log(
      `Unknown browser "${which}". Use: spana install [headless-shell|chrome|all|obscura|blood-browser|ftlc] [--with-deps]`,
    );
    process.exit(1);
  }
  const { installBrowser, installLinuxDeps } = await import("../drivers/browser-install.js");
  try {
    if (withDeps)
      installLinuxDeps(kinds, {
        log: (m) => console.log(m),
      });
    const installed = await Promise.all(
      kinds.map(async (kind) => ({
        kind,
        result: await installBrowser(kind, {
          log: (m) => console.log(m),
        }),
      })),
    );
    for (const { kind, result: r } of installed) {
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
} else if (command === "migrate") {
  const { runMigrateCommand } = await import("./migrate-command.js");
  process.exitCode = runMigrateCommand(args.slice(1));
} else if (command === "cache") {
  const sub = args[1] ?? "inspect";
  let cacheDir = ".spana/cache";
  let match: string | undefined;
  let jsonMode = false;
  for (let i = 2; i < args.length; i++) {
    const next = args[i + 1];
    if ((args[i] === "--dir" || args[i] === "--cache-dir") && next) {
      cacheDir = next;
      i++;
    }
    if (args[i] === "--match" && next) {
      match = next;
      i++;
    }
    if (args[i] === "--json") jsonMode = true;
  }
  const { inspectReplayCache, clearReplayCache, formatCacheInspectTable } =
    await import("./cache-command.js");
  if (sub === "clear") {
    const cleared = clearReplayCache(cacheDir, {
      ...ifDefined(match, (defined) => ({ match: defined })),
    });
    if (cleared.listError !== undefined) {
      const message = `Unable to read replay cache directory ${cleared.cacheDir}: ${cleared.listError}`;
      if (jsonMode) {
        printMachinePayload(
          createMachineFailure(
            "cache",
            {
              errorCode: "CACHE_UNREADABLE",
              message,
              suggestedFix: "Check that the cache path is a readable directory.",
            },
            { ...cleared },
          ),
        );
      } else {
        console.error(message);
      }
      process.exit(1);
    }
    if (jsonMode) {
      printMachinePayload(createMachineSuccess("cache", { ...cleared }));
    } else {
      console.log(
        `Removed ${cleared.removedCount} replay cache entry(ies) from ${cleared.cacheDir}.`,
      );
    }
  } else {
    const inspected = inspectReplayCache(cacheDir);
    if (inspected.listError !== undefined) {
      const message = `Unable to read replay cache directory ${inspected.cacheDir}: ${inspected.listError}`;
      if (jsonMode) {
        printMachinePayload(
          createMachineFailure(
            "cache",
            {
              errorCode: "CACHE_UNREADABLE",
              message,
              suggestedFix: "Check that the cache path is a readable directory.",
            },
            { ...inspected },
          ),
        );
      } else {
        console.log(formatCacheInspectTable(inspected));
      }
      process.exit(1);
    }
    if (jsonMode) {
      printMachinePayload(createMachineSuccess("cache", { ...inspected }));
    } else {
      console.log(formatCacheInspectTable(inspected));
    }
  }
  process.exit(0);
} else if (command === "explore") {
  const { runExploreCommand } = await import("./explore-command.js");
  process.exit(await runExploreCommand(args.slice(1)));
} else if (command === "fuzz") {
  const { runFuzzCommand } = await import("./fuzz-command.js");
  process.exit(await runFuzzCommand(args.slice(1)));
} else if (command === "hierarchy" || command === "selectors") {
  let platform: Platform = "web";
  let pretty = false;
  let jsonMode = false;
  let configPath: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const next = args[i + 1];
    if (args[i] === "--platform" && next) {
      platform = parsePlatform(next) ?? platform;
      i++;
    }
    if (args[i] === "--pretty") pretty = true;
    if (args[i] === "--json") jsonMode = true;
    if (args[i] === "--config" && next) {
      configPath = next;
      i++;
    }
  }
  // Load config for baseUrl/packageName/bundleId
  let config: ProvConfig;
  try {
    const { loadConfig } = await import("./config-loader.js");
    config = (
      await loadConfig({
        ...ifDefined(configPath, (defined) => ({ configPath: defined })),
        allowMissing: true,
      })
    ).config;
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
    const rawWebUrl = config.apps?.web?.url;
    const baseUrl =
      typeof rawWebUrl === "function" ? rawWebUrl({ workerIndex: 0, parallelIndex: 0 }) : rawWebUrl;
    session = await connect({
      platform,
      baseUrl,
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
    const arg = args[i];
    if (arg === undefined) continue;
    const next = args[i + 1];
    if (arg === "--json") {
      jsonMode = true;
    } else if (arg === "--config" && next) {
      configPath = next;
      i++;
    } else if (!arg.startsWith("-")) {
      explicitPath = arg;
    }
  }

  let path = explicitPath ?? "./flows";
  if (!explicitPath) {
    try {
      const { loadConfig } = await import("./config-loader.js");
      const { dirname, resolve } = await import("node:path");
      const loaded = await loadConfig({
        ...ifDefined(configPath, (defined) => ({ configPath: defined })),
        allowMissing: true,
      });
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
    const data = {
      path,
      valid: errorCount === 0,
      flowCount,
      errorCount,
      warningCount,
      issues: results,
    };
    printMachinePayload(
      errorCount === 0
        ? createMachineSuccess("validate", data)
        : createMachineFailure(
            "validate",
            {
              errorCode: "VALIDATION_FAILED",
              message: `${errorCount} validation error(s) found in ${path}.`,
              suggestedFix: "Fix the reported flow validation errors, then rerun `spana validate`.",
              docsUrl: buildDocsUrl("/cli/agent-commands"),
            },
            data,
          ),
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
    const arg = args[i];
    if (arg === undefined) continue;
    const next = args[i + 1];
    if (arg === "--config" && next) {
      configPath = next;
      i++;
    } else if (arg === "--json") {
      jsonMode = true;
    } else if (!arg.startsWith("--")) {
      configPath = arg;
    }
  }
  const { loadConfig } = await import("./config-loader.js");
  try {
    const result = await loadConfig({
      ...ifDefined(configPath, (defined) => ({ configPath: defined })),
    });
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
    const arg = args[i];
    if (arg === undefined) continue;
    const next = args[i + 1];
    if (arg === "--platform" && next) {
      platforms.push(...parsePlatforms(next));
      i++;
    } else if (arg === "--config" && next) {
      configPath = next;
      i++;
    } else if (arg === "--driver" && next) {
      driver = parseDriverKind(next);
      i++;
    } else if (arg === "--appium-url" && next) {
      appiumUrl = next;
      i++;
    } else if (arg === "--caps" && next) {
      capsPath = next;
      i++;
    } else if (arg === "--caps-json" && next) {
      capsJson = next;
      i++;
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
} else if (command === "studio" || command === "ui") {
  let port = 4400;
  let open = true;
  let configPath: string | undefined;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--port" && args[i + 1]) port = Number(args[++i]);
    if (args[i] === "--no-open") open = false;
    if (args[i] === "--config" && args[i + 1]) configPath = args[++i];
  }
  let config: ProvConfig;
  try {
    const { loadConfig } = await import("./config-loader.js");
    config = (
      await loadConfig({
        ...ifDefined(configPath, (defined) => ({ configPath: defined })),
        allowMissing: true,
      })
    ).config;
  } catch (error) {
    console.log(Predicate.isError(error) ? error.message : String(error));
    process.exit(1);
  }
  const { runStudioCommand } = await import("./studio-command.js");
  await runStudioCommand({ port, open, config, configPath, runner: command === "ui" });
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
    const arg = args[i];
    if (arg === undefined) continue;
    const next = args[i + 1];
    if (arg === "--platform" && next) {
      platforms.push(...parsePlatforms(next));
      i++;
    } else if (arg === "--tag" && next) {
      tags = next.split(",");
      i++;
    } else if (arg === "--output" && next) {
      outputPath = next;
      i++;
    } else if (arg === "--preset" && next) {
      preset = next;
      i++;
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
  const success = runInitFlowCommand({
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
  const devices = discoverDevices([
    "web",
    "android",
    "android-tv",
    "ios",
    "tvos",
    "electron",
    "electrobun",
    "macos",
    "windows",
    "linux",
    "wasm",
  ]);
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
    const arg = args[i];
    if (arg === undefined) continue;
    const next = args[i + 1];
    if (arg === "--state-file" && next) {
      stateFile = next;
      i++;
    } else if (arg === "--config" && next) {
      configPath = next;
      i++;
    } else if (arg === "--all") {
      sweepAllHost = true;
    }
  }
  if (!stateFile) {
    try {
      const { loadConfig } = await import("./config-loader.js");
      const { resolve, dirname } = await import("node:path");
      const loaded = await loadConfig({
        ...ifDefined(configPath, (defined) => ({ configPath: defined })),
        allowMissing: true,
      });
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
  const server = new SpanaMcpServer({ compact: args.includes("--compact") });
  await server.runStdio();
} else if (command === "version" || args.includes("--version") || args.includes("-v")) {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, resolve } = await import("node:path");
  let version = "0.0.0";
  const here = dirname(fileURLToPath(import.meta.url));
  for (const rel of ["../../package.json", "../package.json"]) {
    try {
      const pkg: unknown = JSON.parse(readFileSync(resolve(here, rel), "utf-8"));
      if (isRecord(pkg) && typeof pkg["version"] === "string" && pkg["version"]) {
        version = pkg["version"];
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
    "  spana cache [ls|clear] [--cache-dir <path>] [--match <text>]  Inspect or clear the agent replay cache (.spana/cache)",
  );
  console.log(
    "  spana explore <goal>           Explore toward a goal, report findings, emit a .flow.ts draft",
  );
  console.log(
    "  spana fuzz [spec.fuzz.ts]      Zero-LLM property-based fuzzing with LTL checks & ddmin shrink",
  );
  console.log("  spana mcp [--compact]          Start stdio MCP server for coding agents");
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
  console.log(
    '  spana install blood-browser    Download Blood Browser (pinned, checksum-checked) for engine: "blood-browser"',
  );
  console.log("  spana test --ui                Run flows and inspect video and traces in Studio");
  console.log("  spana studio                   Launch Spana Studio UI");
  console.log("  spana init                     Initialize a new spana project");
  console.log("  spana migrate [targetDir]      Convert Playwright tests and config (see --help)");
  console.log("  spana init-flow <name>         Generate a starter .flow.ts file");
  console.log("  spana devices                  List connected devices across platforms");
  console.log("  spana daemon [status|stop]     Inspect or stop warm WDA/UiAutomator2 daemons");
  console.log("  spana version                  Show version");
  console.log("");
  console.log("Options:");
  console.log(
    "  --platform web,android,ios,electron,electrobun,macos,windows,tvos,android-tv  Platforms to test (default: spana.config.ts or web)",
  );
  console.log("  --tag smoke,auth           Filter by tags");
  console.log("  --grep login               Filter by name pattern");
  console.log(
    "  --reporter console|json|junit|html|allure|github|time-sinks Reporter format (default: console)",
  );
  console.log("  --retries <n>              Retry failed flows n times (flake detection)");
  console.log("  --shard <current>/<total>  Distribute flows across CI jobs (LPT balanced)");
  console.log("  --shard-weights <w1,w2>    Relative machine speeds in shard order (e.g. 2,1)");
  console.log("  --shard-plan               Print the plan ID and shard sizes without executing");
  console.log("  --shard-plan-id <id>       Require the same partition as the first shard");
  console.log("  --timings <path>           Timings JSON file or directory for balanced sharding");
  console.log("  --write-timings <path>     Write/merge portable flow timings JSON after run");
  console.log("  --bail <n>                 Abort after N failures");
  console.log("  --debug-on-failure         Open an interactive REPL on the first failed flow");
  console.log("  --last-failed              Rerun only flows that failed in the last Spana run");
  console.log("  --changed                  Run only changed flow files from git");
  console.log("  --changed-since <ref>      Run configured CI test filters against git base ref");
  console.log(
    "  --strict-cache             Replay agent steps only: fail on a missing or stale recording, never call the model",
  );
  console.log("  --no-cache                 Ignore replay recordings and run agent steps live");
  console.log("  --cache-dir <path>         Replay cache directory (default: .spana/cache)");
  console.log("  --watch                    Rerun automatically when flow/config files change");
  console.log("  --quiet, -q                Only show failures and final summary");
  console.log("  --device <id>              Target a specific device by ID");
  console.log("  --parallel                 Auto-discover devices and run in parallel");
  console.log("  --workers <n>              Max parallel workers per platform");
  console.log(
    "  --processes <m>            OS worker processes sharing a dynamic longest-first queue",
  );
  console.log("  --max-contexts-per-browser <n>  Web worker contexts in one browser process");
  console.log(
    "  --virtual-clock            Run pages on app.clock; waitForIdle() skips their timers",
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
