import { Effect } from "effect";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ifDefined, ifTruthy, whenObj } from "../core/compact.js";
import { isRecord } from "../core/type-guards.js";
import { runEffectPromise } from "../effect/runtime.js";
import { isActionGenerator, type ActionGenerator, type FuzzAction } from "../fuzz/actions.js";
import { isExtractorCell, type ExtractorCell } from "../fuzz/extract.js";
import { isFormula, type Formula } from "../fuzz/ltl.js";
import type { FuzzRunResult, FuzzSpec } from "../fuzz/runner.js";
import {
  buildDocsUrl,
  createMachineFailure,
  createMachineSuccess,
  printMachinePayload,
} from "../machine.js";
import type * as LocalRuntime from "../runtime/local.js";
import type { Platform } from "../schemas/selector.js";
import { normalizeErrorMessage } from "./command-errors.js";
import type { LoadedConfig } from "./config-loader.js";

const USAGE = `Usage: spana fuzz [spec.fuzz.ts] [options]

  --url <url>                Web start URL (default: apps.web.url)
  --platform <web|ios|android>  Target platform (default: web)
  --device <id>              Device/simulator/emulator id (see \`spana devices\`)
  --steps <n>                Maximum fuzz actions (default: 100)
  --duration <ms>            Wall-clock budget in ms (default: 30000)
  --seed <n>                 Deterministic 32-bit PRNG seed
  --shrink / --no-shrink     Shrink failing trace with ddmin (default: --shrink)
  --shrink-timeout <ms>      Max wall-clock budget for shrinking (default: 30000)
  --allow-origin <origin>    Allowed navigation origin (repeatable; defaults to start URL origin)
  --allow-console-errors     Do not fail on console.error entries
  --export-flow <file>       Write shrunk failing trace as a runnable .flow.ts file
  --output-dir <dir>         Write report.json + optional regression flow
  --engine <cdp|blood-browser|playwright>  Web browser engine override
  --headed                   Web: show the browser window
  --json                     Print versioned JSON machine envelope on stdout
  --config <path>            Config file path
  --help, -h                 Show this help message

Exit code: 1 on violation or error, 0 when no property was violated.`;

type FuzzWebEngine = "cdp" | "blood-browser" | "playwright";

export interface FuzzArgs {
  readonly specPath?: string;
  readonly url?: string;
  readonly platform: Platform;
  readonly device?: string;
  readonly steps: number;
  readonly durationMs: number;
  readonly seed?: number;
  readonly shrink: boolean;
  readonly shrinkTimeoutMs: number;
  readonly allowedOrigins: string[];
  readonly allowConsoleErrors: boolean;
  readonly exportFlowPath?: string;
  readonly outputDir?: string;
  readonly engine?: FuzzWebEngine;
  readonly headed: boolean;
  readonly json: boolean;
  readonly configPath?: string;
  readonly help: boolean;
}

type SpanaConfig = LoadedConfig["config"];
type LocalRuntimeModule = typeof LocalRuntime;
type BuiltRuntime = Awaited<ReturnType<LocalRuntimeModule["buildWebRuntime"]>>;

function parsePositiveInt(raw: string | undefined, flag: string): number | { error: string } {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return { error: `${flag} requires a positive integer` };
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    return { error: `${flag} requires a positive integer` };
  }
  return value;
}

function parseNonNegInt(raw: string | undefined, flag: string): number | { error: string } {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return { error: `${flag} requires a 32-bit non-negative integer` };
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
    return { error: `${flag} requires a 32-bit non-negative integer` };
  }
  return value;
}

function parseFuzzPlatform(raw: string | undefined): Platform | null {
  switch (raw) {
    case "web":
    case "android":
    case "ios":
      return raw;
    default:
      return null;
  }
}

function parseFuzzEngine(raw: string | undefined): FuzzWebEngine | null {
  switch (raw) {
    case "cdp":
    case "blood-browser":
    case "playwright":
      return raw;
    default:
      return null;
  }
}

interface MutableFuzzArgs {
  specPath?: string | undefined;
  url?: string | undefined;
  platform: Platform;
  device?: string | undefined;
  steps: number;
  durationMs: number;
  seed?: number | undefined;
  shrink: boolean;
  shrinkTimeoutMs: number;
  allowedOrigins: string[];
  allowConsoleErrors: boolean;
  exportFlowPath?: string | undefined;
  outputDir?: string | undefined;
  engine?: FuzzWebEngine | undefined;
  headed: boolean;
  configPath?: string | undefined;
  help: boolean;
}

type FuzzFlagHandler = (
  state: MutableFuzzArgs,
  next: () => string | undefined,
) => string | undefined;

function applyStringFlag(
  error: string,
  assign: (state: MutableFuzzArgs, value: string) => void,
): FuzzFlagHandler {
  return (state, next) => {
    const value = next();
    if (!value || value.startsWith("-")) return error;
    assign(state, value);
    return undefined;
  };
}

function applyIntFlag(
  flag: string,
  parser: (raw: string | undefined, name: string) => number | { error: string },
  assign: (state: MutableFuzzArgs, value: number) => void,
): FuzzFlagHandler {
  return (state, next) => {
    const parsed = parser(next(), flag);
    if (typeof parsed !== "number") return parsed.error;
    assign(state, parsed);
    return undefined;
  };
}

const FUZZ_FLAG_HANDLERS: Record<string, FuzzFlagHandler> = {
  "--help": (s) => {
    s.help = true;
    return undefined;
  },
  "-h": (s) => {
    s.help = true;
    return undefined;
  },
  "--json": () => undefined,
  "--headed": (s) => {
    s.headed = true;
    return undefined;
  },
  "--shrink": (s) => {
    s.shrink = true;
    return undefined;
  },
  "--no-shrink": (s) => {
    s.shrink = false;
    return undefined;
  },
  "--allow-console-errors": (s) => {
    s.allowConsoleErrors = true;
    return undefined;
  },
  "--url": (s, next) => {
    const value = next();
    if (!value || value.startsWith("-")) return "--url requires a URL";
    if (!URL.canParse(value)) return "--url must be an absolute URL";
    s.url = value;
    return undefined;
  },
  "--platform": (s, next) => {
    const parsed = parseFuzzPlatform(next());
    if (!parsed) return "--platform must be web, android, or ios";
    s.platform = parsed;
    return undefined;
  },
  "--device": applyStringFlag("--device requires an ID", (s, v) => {
    s.device = v;
  }),
  "--steps": applyIntFlag("--steps", parsePositiveInt, (s, v) => {
    s.steps = v;
  }),
  "--duration": applyIntFlag("--duration", parsePositiveInt, (s, v) => {
    s.durationMs = v;
  }),
  "--seed": applyIntFlag("--seed", parseNonNegInt, (s, v) => {
    s.seed = v;
  }),
  "--shrink-timeout": applyIntFlag("--shrink-timeout", parsePositiveInt, (s, v) => {
    s.shrinkTimeoutMs = v;
  }),
  "--allow-origin": (s, next) => {
    const value = next();
    if (!value || value.startsWith("-")) return "--allow-origin requires an origin";
    try {
      if (new URL(value).origin !== value) return "--allow-origin must be a canonical origin";
    } catch {
      return "--allow-origin must be a canonical origin";
    }
    s.allowedOrigins.push(value);
    return undefined;
  },
  "--export-flow": applyStringFlag("--export-flow requires a file path", (s, v) => {
    s.exportFlowPath = v;
  }),
  "--output-dir": applyStringFlag("--output-dir requires a directory path", (s, v) => {
    s.outputDir = v;
  }),
  "--engine": (s, next) => {
    const parsed = parseFuzzEngine(next());
    if (!parsed) return "--engine must be cdp, blood-browser, or playwright";
    s.engine = parsed;
    return undefined;
  },
  "--config": applyStringFlag("--config requires a path", (s, v) => {
    s.configPath = v;
  }),
};

/** Parse CLI arguments for `spana fuzz`. */
export function parseFuzzArgs(
  args: readonly string[],
): FuzzArgs | { error: string; json: boolean } {
  const json = args.includes("--json");
  const state: MutableFuzzArgs = {
    platform: "web",
    steps: 100,
    durationMs: 30_000,
    shrink: true,
    shrinkTimeoutMs: 30_000,
    allowedOrigins: [],
    allowConsoleErrors: false,
    headed: false,
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    const handler = Object.hasOwn(FUZZ_FLAG_HANDLERS, arg) ? FUZZ_FLAG_HANDLERS[arg] : undefined;
    if (handler) {
      const error = handler(state, () => args[++i]);
      if (error) return { error, json };
      continue;
    }
    if (arg.startsWith("-")) return { error: `Unknown option ${JSON.stringify(arg)}`, json };
    if (!state.specPath) state.specPath = arg;
    else return { error: `Unexpected extra argument ${JSON.stringify(arg)}`, json };
  }

  return {
    ...(state.specPath ? { specPath: state.specPath } : {}),
    ...(state.url ? { url: state.url } : {}),
    platform: state.platform,
    ...(state.device ? { device: state.device } : {}),
    steps: state.steps,
    durationMs: state.durationMs,
    ...(state.seed !== undefined ? { seed: state.seed } : {}),
    shrink: state.shrink,
    shrinkTimeoutMs: state.shrinkTimeoutMs,
    allowedOrigins: state.allowedOrigins,
    allowConsoleErrors: state.allowConsoleErrors,
    ...(state.exportFlowPath ? { exportFlowPath: state.exportFlowPath } : {}),
    ...(state.outputDir ? { outputDir: state.outputDir } : {}),
    ...(state.engine ? { engine: state.engine } : {}),
    headed: state.headed,
    json,
    ...(state.configPath ? { configPath: state.configPath } : {}),
    help: state.help,
  };
}

function isFuzzSpec(value: unknown): value is FuzzSpec {
  return isRecord(value) && isRecord(value["properties"]);
}

/**
 * Load a `.fuzz.ts` specification file supporting both `export default defineFuzzSpec(...)`
 * and Bombadil-style named exports (`Formula`, `ActionGenerator`, `ExtractorCell`).
 */
async function loadFuzzSpec(specPath: string): Promise<FuzzSpec> {
  const absPath = resolve(specPath);
  const mod: unknown = await import(pathToFileURL(absPath).href);
  if (!isRecord(mod)) {
    throw new Error(`Fuzz spec ${specPath} did not export an object`);
  }
  const defaultExport = mod["default"];
  if (isFuzzSpec(defaultExport)) {
    return defaultExport;
  }
  const properties: Record<string, Formula> = {};
  const extractors: ExtractorCell<unknown>[] = [];
  let actionsGen: ActionGenerator<FuzzAction> | undefined;
  for (const [key, value] of Object.entries(mod)) {
    if (isFormula(value)) {
      properties[key] = value;
    } else if (isExtractorCell(value)) {
      extractors.push(value);
    } else if (!actionsGen && isActionGenerator(value)) {
      actionsGen = value;
    }
  }
  return {
    name: specPath,
    properties,
    ...(extractors.length > 0 ? { extractors } : {}),
    ...(actionsGen ? { actions: actionsGen } : {}),
  };
}

function resolveStartUrl(config: SpanaConfig, opts: FuzzArgs): string | undefined {
  if (opts.url) return opts.url;
  const cfgUrl = config.apps?.web?.url;
  return typeof cfgUrl === "function" ? cfgUrl({ workerIndex: 0, parallelIndex: 0 }) : cfgUrl;
}

function printFailure(message: string, json: boolean, errorCode: string): number {
  if (json) {
    printMachinePayload(
      createMachineFailure("fuzz", {
        errorCode,
        message,
        suggestedFix: "Run `spana fuzz --help` to inspect supported options.",
        docsUrl: buildDocsUrl("/guides/property-fuzzing/"),
      }),
    );
    return 1;
  }
  console.error(message);
  return 1;
}

async function resolveNativeDevice(opts: FuzzArgs) {
  if (!opts.device) return { ok: true as const, device: null };
  const { findDeviceById } = await import("../device/discover.js");
  const device = findDeviceById(opts.device);
  if (!device) {
    return { ok: false as const, message: `Device ${opts.device} not found.` };
  }
  if (device.platform !== opts.platform) {
    return {
      ok: false as const,
      message: `Device ${opts.device} is ${device.platform}, not ${opts.platform}.`,
    };
  }
  return { ok: true as const, device };
}

async function buildFuzzRuntime(
  runtimeMod: LocalRuntimeModule,
  config: SpanaConfig,
  opts: FuzzArgs,
  resolveFromConfig: (p: string) => string,
): Promise<BuiltRuntime> {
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
          ...ifTruthy(opts.engine, (engine) => ({ engine })),
          ...whenObj(opts.headed, { headless: false }),
        },
      },
    });
  }

  const target = await resolveNativeDevice(opts);
  if (!target.ok) throw new Error(target.message);
  const mobile = await import("../runtime/local-mobile.js");
  const built =
    opts.platform === "ios"
      ? await mobile.buildLocalIOSRuntime(config, target.device, resolveFromConfig)
      : await mobile.buildLocalAndroidRuntime(config, target.device, resolveFromConfig);
  if (!built) {
    throw new Error(
      `No ${opts.platform} target found. Check with \`spana doctor --platform ${opts.platform}\`.`,
    );
  }
  return built;
}

function logSummary(result: FuzzRunResult, exportedPath: string | undefined): void {
  const out = process.stderr;
  out.write(
    `fuzz (${result.platform}) seed=${result.seed} steps=${result.steps} ` +
      `duration=${(result.durationMs / 1000).toFixed(2)}s rate=${result.actionsPerSecond}/s ` +
      `states=${result.uniqueStates} urls=${result.visitedUrls.length} end=${result.endReason}\n`,
  );
  for (const v of result.violations) {
    out.write(
      `  VIOLATION [${v.propertyName}] step=${v.step} url=${v.url}\n` +
        `    reason: ${v.reason}\n` +
        `    trace: ${v.originalTrace.length} -> ${v.shrunkTrace.length} step(s)` +
        `${v.shrinkReason ? ` (${v.shrinkReason}, ${v.shrinkAttempts} replay(s))` : ""}\n`,
    );
  }
  if (exportedPath) {
    out.write(`  regression flow: ${exportedPath}\n`);
  }
}

/** `spana fuzz`: returns process exit code. */
export async function runFuzzCommand(args: readonly string[]): Promise<number> {
  const parsed = parseFuzzArgs(args);
  if ("error" in parsed) {
    return printFailure(parsed.error, parsed.json, "FUZZ_INVALID_ARGS");
  }
  if (parsed.help) {
    console.log(USAGE);
    return 0;
  }

  let spec: FuzzSpec | undefined;
  if (parsed.specPath) {
    try {
      spec = await loadFuzzSpec(parsed.specPath);
    } catch (err) {
      return printFailure(
        `Failed to load fuzz spec ${parsed.specPath}: ${normalizeErrorMessage(err)}`,
        parsed.json,
        "FUZZ_SPEC_LOAD_FAILED",
      );
    }
  }

  const origConsoleLog = console.log;
  // Runtime builders emit informational logs via console.log; keep stdout clean for --json.
  if (parsed.json) console.log = console.error;

  try {
    const { loadConfig } = await import("./config-loader.js");
    const { config, configPath } = await loadConfig({
      ...ifDefined(parsed.configPath, (defined) => ({ configPath: defined })),
      allowMissing: true,
    });
    const configDir = configPath ? dirname(configPath) : process.cwd();
    const resolveFromConfig = (p: string) => resolve(configDir, p);
    const startUrl = parsed.platform === "web" ? resolveStartUrl(config, parsed) : undefined;
    if (parsed.platform === "web" && !startUrl) {
      console.log = origConsoleLog;
      return printFailure(
        "Missing start URL. Pass --url <url> or set apps.web.url in spana.config.ts.",
        parsed.json,
        "FUZZ_MISSING_URL",
      );
    }

    const runtimeMod = await import("../runtime/local.js");
    const built = await buildFuzzRuntime(runtimeMod, config, parsed, resolveFromConfig);
    const { createPromiseApp } = await import("../api/app.js");
    const { runFuzzSession } = await import("../fuzz/runner.js");

    try {
      const app = createPromiseApp(
        built.runtime.driver,
        built.engineConfig.appId,
        built.engineConfig.coordinatorConfig,
        undefined,
        { platform: parsed.platform },
      );
      if (parsed.platform === "web" && startUrl) {
        await app.openLink(startUrl);
      } else {
        await app.launch();
      }

      const driver = built.runtime.driver;
      const parse = built.engineConfig.coordinatorConfig.parse;
      const dumpNativeHierarchy =
        parsed.platform === "web"
          ? undefined
          : async () => parse(await runEffectPromise(Effect.orDie(driver.dumpHierarchy)));

      const resetApp =
        parsed.platform === "web" && startUrl
          ? async () => {
              await app.clearStorage().catch(() => {});
              await app.openLink(startUrl);
            }
          : async () => {
              await app.launch({ clearState: true });
            };

      const result = await runFuzzSession({
        app,
        platform: parsed.platform,
        ...(startUrl ? { startUrl } : {}),
        ...(parsed.seed !== undefined ? { seed: parsed.seed } : {}),
        maxSteps: parsed.steps,
        timeoutMs: parsed.durationMs,
        ...(spec ? { spec } : {}),
        ...(parsed.allowedOrigins.length > 0 ? { allowedOrigins: parsed.allowedOrigins } : {}),
        allowConsoleErrors: parsed.allowConsoleErrors,
        shrink: parsed.shrink,
        shrinkOptions: { timeoutMs: parsed.shrinkTimeoutMs },
        resetApp,
        ...(dumpNativeHierarchy ? { dumpNativeHierarchy } : {}),
      });

      let exportedPath: string | undefined;
      if (parsed.outputDir) {
        const absDir = resolve(parsed.outputDir);
        mkdirSync(absDir, { recursive: true });
        writeFileSync(join(absDir, "report.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
        if (result.flowCode && !parsed.exportFlowPath) {
          exportedPath = join(absDir, "regression.flow.ts");
          writeFileSync(exportedPath, result.flowCode, "utf8");
        }
      }
      if (parsed.exportFlowPath && result.flowCode) {
        exportedPath = resolve(parsed.exportFlowPath);
        mkdirSync(dirname(exportedPath), { recursive: true });
        writeFileSync(exportedPath, result.flowCode, "utf8");
      }

      console.log = origConsoleLog;
      if (parsed.json) {
        printMachinePayload(
          createMachineSuccess("fuzz", {
            ...result,
            ...(exportedPath ? { exportedFlowPath: exportedPath } : {}),
          }),
        );
      } else {
        logSummary(result, exportedPath);
      }
      return result.violations.length > 0 || result.endReason === "error" ? 1 : 0;
    } finally {
      await built.runtime.cleanup();
    }
  } catch (err) {
    console.log = origConsoleLog;
    return printFailure(
      `fuzz failed: ${normalizeErrorMessage(err)}`,
      parsed.json,
      "FUZZ_RUNTIME_ERROR",
    );
  }
}
