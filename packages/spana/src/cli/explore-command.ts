import { Effect } from "effect";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { createPromiseApp } from "../api/app.js";
import type { ExploreChanges, ExploreRunOptions, ExploreRunResult } from "../api/explore.js";
import { ifDefined, ifTruthy, whenObj } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import type * as LocalRuntime from "../runtime/local.js";
import type { Platform } from "../schemas/selector.js";
import { normalizeErrorMessage } from "./command-errors.js";
import type { LoadedConfig } from "./config-loader.js";

const USAGE = `Usage: spana explore "<goal>" [options]

  --platform <web|ios|android>  Target (default: web)
  --device <id>                 Device/simulator/emulator id (see \`spana devices\`)
  --url <url>                   Web start URL (default: apps.web.url)
  --session <file>              Web: start signed in from a saved storage state JSON
  --changed-since <ref>         Explore what changed since <ref>; skips docs/test-only changes
  --context <text>              Vocabulary and already-reviewed findings to skip
  --max-steps <n>               Planning turns (default 8, max 100)
  --timeout <ms>                Wall-clock budget (default 600000, max 7200000)
  --output-dir <dir>            Report + finding screenshots (default .spana/explore/<time>)
  --output <file>               Also write the executed actions as a .flow.ts draft
  --json                        Print the result as JSON on stdout
  --headed                      Web: show the browser
  --config <path>               Config file

Exit code: 1 when an "issue" is found or the run fails, else 0.`;

interface ExploreArgs {
  goal?: string;
  platform: Platform;
  device?: string | undefined;
  url?: string | undefined;
  session?: string | undefined;
  changedSince?: string | undefined;
  context?: string | undefined;
  maxSteps?: number;
  timeoutMs?: number;
  outputDir?: string | undefined;
  output?: string | undefined;
  json: boolean;
  headed: boolean;
  configPath?: string | undefined;
}

type ParsedExploreArgs = ExploreArgs & { goal: string };
type SpanaConfig = LoadedConfig["config"];
type ExploreEvent = Parameters<NonNullable<ExploreRunOptions["onEvent"]>>[0];
type LocalRuntimeModule = typeof LocalRuntime;
type BuiltRuntime = Awaited<ReturnType<LocalRuntimeModule["buildWebRuntime"]>>;

interface ExploreParseState {
  out: ExploreArgs;
  platformRaw: string | undefined;
}

type ValueFlagHandler = (state: ExploreParseState, value: string | undefined) => void;
type BoolFlagHandler = (out: ExploreArgs) => void;

const VALUE_FLAG_HANDLERS = new Map<string, ValueFlagHandler>([
  [
    "--platform",
    (state, value) => {
      state.platformRaw = value;
    },
  ],
  [
    "--device",
    (state, value) => {
      state.out.device = value;
    },
  ],
  [
    "--url",
    (state, value) => {
      state.out.url = value;
    },
  ],
  [
    "--session",
    (state, value) => {
      state.out.session = value;
    },
  ],
  [
    "--changed-since",
    (state, value) => {
      state.out.changedSince = value;
    },
  ],
  [
    "--context",
    (state, value) => {
      state.out.context = value;
    },
  ],
  [
    "--max-steps",
    (state, value) => {
      state.out.maxSteps = Number(value);
    },
  ],
  [
    "--timeout",
    (state, value) => {
      state.out.timeoutMs = Number(value);
    },
  ],
  [
    "--output-dir",
    (state, value) => {
      state.out.outputDir = value;
    },
  ],
  [
    "--output",
    (state, value) => {
      state.out.output = value;
    },
  ],
  [
    "--config",
    (state, value) => {
      state.out.configPath = value;
    },
  ],
]);

const BOOL_FLAG_HANDLERS = new Map<string, BoolFlagHandler>([
  [
    "--json",
    (out) => {
      out.json = true;
    },
  ],
  [
    "--headed",
    (out) => {
      out.headed = true;
    },
  ],
]);

const VALID_EXPLORE_PLATFORMS = new Set<string>(["web", "ios", "android"]);

function isExplorePlatform(value: string | undefined): value is "web" | "ios" | "android" {
  return value !== undefined && VALID_EXPLORE_PLATFORMS.has(value);
}

function validateExploreArgs(
  out: ExploreArgs,
  platformRaw: string | undefined,
): ParsedExploreArgs | { error: string } {
  if (!out.goal) return { error: "Missing goal" };
  if (!isExplorePlatform(platformRaw)) {
    return { error: `--platform must be web, ios or android (got ${String(platformRaw)})` };
  }
  out.platform = platformRaw;

  if (out.maxSteps !== undefined) {
    if (!Number.isInteger(out.maxSteps) || out.maxSteps < 1 || out.maxSteps > 100) {
      return { error: "--max-steps must be between 1 and 100" };
    }
  }
  if (out.timeoutMs !== undefined) {
    if (!Number.isFinite(out.timeoutMs) || out.timeoutMs < 1 || out.timeoutMs > 7_200_000) {
      return { error: "--timeout must be between 1 and 7200000 ms" };
    }
  }
  if (out.session && out.platform !== "web") {
    return {
      error:
        "--session restores a web storage state and works only with --platform web. On iOS/Android, sign in as the first part of the goal instead.",
    };
  }
  return { ...out, goal: out.goal };
}

export function parseExploreArgs(args: string[]): ParsedExploreArgs | { error: string } {
  const state: ExploreParseState = {
    out: { platform: "web", json: false, headed: false },
    platformRaw: "web",
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    const valueHandler = VALUE_FLAG_HANDLERS.get(arg);
    if (valueHandler) {
      const value = args[i + 1];
      if (value === undefined) return { error: `Missing value for ${arg}` };
      if (value.length === 0) return { error: `${arg} requires a non-empty value` };
      valueHandler(state, value);
      i++;
      continue;
    }
    const boolHandler = BOOL_FLAG_HANDLERS.get(arg);
    if (boolHandler) {
      boolHandler(state.out);
      continue;
    }
    if (arg.startsWith("--")) return { error: `Unknown option ${arg}` };
    if (!state.out.goal) state.out.goal = arg;
    else return { error: `Unexpected extra argument ${arg}` };
  }
  return validateExploreArgs(state.out, state.platformRaw);
}

function logStderr(s: string): void {
  process.stderr.write(`${s}\n`);
}

async function collectChanges(baseRef: string, cwd: string): Promise<ExploreChanges> {
  const { collectGitChanges } = await import("../core/filters.js");
  const changes = collectGitChanges(baseRef, cwd);
  const gitLog = spawnSync(
    "git",
    ["log", "--format=%s%n%b", `${changes.mergeBase ?? baseRef}..HEAD`],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  const description =
    !gitLog.error && gitLog.status === 0
      ? gitLog.stdout.trim().slice(0, 4000) || undefined
      : undefined;
  return {
    baseRef,
    files: changes.files,
    diff: changes.diff,
    ...ifDefined(description, (defined) => ({ description: defined })),
  };
}

export function escapeTerminalControl(value: string): string {
  return value.replaceAll(/[\p{Cc}\p{Cf}]/gu, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return `\\u${code.toString(16).padStart(4, "0")}`;
  });
}

export function formatExploreSummary(result: ExploreRunResult, reportPath: string): string[] {
  const lines = [
    "",
    `ended: ${escapeTerminalControl(result.endReason)} after ${result.steps} step(s), ${(result.durationMs / 1000).toFixed(1)} s`,
  ];
  if (result.error) lines.push(`error: ${escapeTerminalControl(result.error)}`);
  lines.push(`assessment: ${escapeTerminalControl(result.assessment)}`);
  const issues = result.findings.filter((f) => f.severity === "issue").length;
  lines.push(`findings: ${issues} issue(s), ${result.findings.length - issues} warning(s)`);
  const cost = result.usage.cost !== undefined ? `, cost $${result.usage.cost.toFixed(4)}` : "";
  lines.push(`tokens: ${result.usage.totalTokens}${cost}`);
  lines.push(`report: ${escapeTerminalControl(reportPath)}`);
  return lines;
}

function printSummary(result: ExploreRunResult, reportPath: string): void {
  for (const line of formatExploreSummary(result, reportPath)) logStderr(line);
}

async function loadOptionalChanges(
  changedSince: string | undefined,
): Promise<{ ok: true; changes?: ExploreChanges } | { ok: false }> {
  if (!changedSince) return { ok: true };
  try {
    const changes = await collectChanges(changedSince, process.cwd());
    return { ok: true, changes };
  } catch (err) {
    console.error(`--changed-since ${changedSince} failed: ${normalizeErrorMessage(err)}`);
    return { ok: false };
  }
}

async function resolveNativeDevice(opts: ParsedExploreArgs) {
  if (!opts.device) return { ok: true as const, device: null };
  const { findDeviceById } = await import("../device/discover.js");
  const device = findDeviceById(opts.device);
  if (!device) {
    console.error(`Device ${opts.device} not found. Run \`spana devices\` to list targets.`);
    return { ok: false as const };
  }
  if (device.platform !== opts.platform) {
    console.error(`Device ${opts.device} is ${device.platform}, not ${opts.platform}.`);
    return { ok: false as const };
  }
  return { ok: true as const, device };
}

async function buildExploreRuntime(
  runtimeMod: LocalRuntimeModule,
  config: SpanaConfig,
  opts: ParsedExploreArgs,
  resolveFromConfig: (p: string) => string,
): Promise<BuiltRuntime | null> {
  if (opts.platform === "web") {
    return runtimeMod.buildWebRuntime({
      ...config,
      apps: {
        ...config.apps,
        web: { ...config.apps?.web, ...ifTruthy(opts.url, (v) => ({ url: v })) },
      },
      execution: {
        ...config.execution,
        web: {
          ...config.execution?.web,
          ...whenObj(opts.headed, { headless: false }),
          ...ifTruthy(opts.session, (v) => ({ storageState: resolve(v) })),
        },
      },
    });
  }

  const target = await resolveNativeDevice(opts);
  if (!target.ok) return null;

  const mobile = await import("../runtime/local-mobile.js");
  const built =
    opts.platform === "ios"
      ? await mobile.buildLocalIOSRuntime(config, target.device, resolveFromConfig)
      : await mobile.buildLocalAndroidRuntime(config, target.device, resolveFromConfig);
  if (!built) {
    const kind = opts.platform === "ios" ? "simulator" : "emulator";
    console.error(
      `No ${opts.platform} target: boot a ${kind} or connect a device, and set apps.${opts.platform} in spana.config.ts. Check with \`spana doctor --platform ${opts.platform}\`.`,
    );
  }
  return built;
}

async function startExploreRuntime(
  config: SpanaConfig,
  opts: ParsedExploreArgs,
  resolveFromConfig: (p: string) => string,
): Promise<BuiltRuntime | null> {
  const runtimeMod = await import("../runtime/local.js");
  try {
    return await buildExploreRuntime(runtimeMod, config, opts, resolveFromConfig);
  } catch (err) {
    console.error(`explore failed to start ${opts.platform}: ${normalizeErrorMessage(err)}`);
    return null;
  }
}

export function formatExploreEvent(e: ExploreEvent): string | undefined {
  if (e.type === "step") {
    return `step ${e.step}: ${e.actions} action(s), ${((e.durationMs ?? 0) / 1000).toFixed(1)} s`;
  }
  if (e.type === "finding" && e.finding) {
    const severity = e.finding.severity === "issue" ? "ISSUE" : "warning";
    const suffix = e.finding.url ? ` (${escapeTerminalControl(e.finding.url)})` : "";
    return `  ${severity}: ${escapeTerminalControl(e.finding.title)}${suffix}`;
  }
  if (e.type === "action-error") {
    return `  action failed: ${escapeTerminalControl(e.message)}`;
  }
  return undefined;
}

function logExploreEvent(e: ExploreEvent): void {
  const line = formatExploreEvent(e);
  if (line !== undefined) logStderr(line);
}

function writeExploreOutputs(
  result: ExploreRunResult,
  outputDir: string,
  opts: ParsedExploreArgs,
  formatExploreReport: (r: ExploreRunResult) => string,
): void {
  mkdirSync(outputDir, { recursive: true });
  const reportPath = join(outputDir, "report.md");
  writeFileSync(reportPath, formatExploreReport(result), "utf8");
  writeFileSync(join(outputDir, "report.json"), JSON.stringify(result, null, 2), "utf8");
  if (opts.output) {
    const absOut = resolve(opts.output);
    mkdirSync(dirname(absOut), { recursive: true });
    writeFileSync(absOut, result.flowCode, "utf8");
    logStderr(`flow draft (${result.actions.length} actions): ${escapeTerminalControl(absOut)}`);
  }
  printSummary(result, reportPath);
  if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else if (!opts.output) process.stdout.write(result.flowCode); // keeps `spana explore "x" > flow.ts` working
}

function resolveStartUrl(config: SpanaConfig, opts: ParsedExploreArgs): string | undefined {
  if (opts.url) return opts.url;
  const cfgUrl = config.apps?.web?.url;
  return typeof cfgUrl === "function" ? cfgUrl({ workerIndex: 0, parallelIndex: 0 }) : cfgUrl;
}

async function createScreenDescriber(
  platform: Platform,
  app: ReturnType<typeof createPromiseApp>,
  built: BuiltRuntime,
): Promise<(() => Promise<string>) | undefined> {
  if (platform === "web") return undefined;
  const { captureCompactScreenSummary } = await import("../api/agent-fixture.js");
  const { summarizeElementTree } = await import("../api/explore.js");
  const driver = built.runtime.driver;
  const parse = built.engineConfig.coordinatorConfig.parse;
  // Native screens and system sheets live outside the webview DOM, so the model also gets the native tree.
  return async () => {
    const dom = await captureCompactScreenSummary(app);
    const native = await runEffectPromise(Effect.orDie(driver.dumpHierarchy))
      .then((raw) => summarizeElementTree(parse(raw)))
      .catch(() => "");
    return native ? `${dom}\nNATIVE:\n${native}` : dom;
  };
}

async function executeExploreSession(
  built: BuiltRuntime,
  config: SpanaConfig,
  opts: ParsedExploreArgs,
  changes: ExploreChanges | undefined,
  outputDir: string,
): Promise<number> {
  const { runtime, engineConfig } = built;
  const { createPromiseApp } = await import("../api/app.js");
  const { runExploreLoop, formatExploreReport } = await import("../api/explore.js");

  try {
    const app = createPromiseApp(
      runtime.driver,
      engineConfig.appId,
      engineConfig.coordinatorConfig,
      undefined,
      { platform: opts.platform },
    );

    if (opts.platform === "web") {
      const url = resolveStartUrl(config, opts);
      if (url) await app.openLink(url);
    } else {
      await app.launch();
    }

    const describeScreen = await createScreenDescriber(opts.platform, app, built);
    logStderr(`exploring (${opts.platform}): ${escapeTerminalControl(opts.goal)}`);
    const result = await runExploreLoop({
      goal: opts.goal,
      app,
      provider: config.agent,
      maxSteps: opts.maxSteps,
      timeoutMs: opts.timeoutMs,
      context: opts.context,
      changes,
      describeScreen,
      outputDir,
      onEvent: logExploreEvent,
    });

    writeExploreOutputs(result, outputDir, opts, formatExploreReport);
    const hasIssue = result.findings.some((f) => f.severity === "issue");
    return hasIssue || result.endReason === "error" ? 1 : 0;
  } catch (err) {
    console.error(`explore failed: ${normalizeErrorMessage(err)}`);
    return 1;
  } finally {
    await runtime.cleanup();
  }
}

/** `spana explore`: returns the process exit code. */
export async function runExploreCommand(args: string[]): Promise<number> {
  const parsed = parseExploreArgs(args);
  if ("error" in parsed) {
    console.error(`${parsed.error}\n\n${USAGE}`);
    return 1;
  }

  const { loadConfig } = await import("./config-loader.js");
  const { config, configPath } = await loadConfig({
    ...ifDefined(parsed.configPath, (defined) => ({ configPath: defined })),
    allowMissing: true,
  });
  const configDir = configPath ? dirname(configPath) : process.cwd();
  const resolveFromConfig = (p: string) => resolve(configDir, p);

  const changeResult = await loadOptionalChanges(parsed.changedSince);
  if (!changeResult.ok) return 1;

  const { isNonAppChange } = await import("../api/explore.js");
  // Skip before booting a browser or device when there is nothing to explore.
  if (
    changeResult.changes &&
    (changeResult.changes.files.length === 0 || isNonAppChange(changeResult.changes.files))
  ) {
    logStderr(`skipped: no app changes since ${parsed.changedSince}`);
    return 0;
  }

  const outputDir = resolve(
    parsed.outputDir ??
      join(".spana", "explore", new Date().toISOString().replaceAll(/[:.]/g, "-")),
  );

  // Runtime builders print with console.log; keep stdout for the JSON result or the flow draft.
  console.log = console.error;

  const built = await startExploreRuntime(config, parsed, resolveFromConfig);
  if (!built) return 1;

  return executeExploreSession(built, config, parsed, changeResult.changes, outputDir);
}
