import { ifTruthy, whenObj } from "../core/compact.js";
import { runEffectPromise } from "../effect/runtime.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Platform } from "../schemas/selector.js";
import type { ExploreChanges, ExploreRunResult } from "../api/explore.js";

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
  device?: string;
  url?: string;
  session?: string;
  changedSince?: string;
  context?: string;
  maxSteps?: number;
  timeoutMs?: number;
  outputDir?: string;
  output?: string;
  json: boolean;
  headed: boolean;
  configPath?: string;
}

export function parseExploreArgs(
  args: string[],
): (ExploreArgs & { goal: string }) | { error: string } {
  const out: ExploreArgs = { platform: "web", json: false, headed: false };
  let platformRaw: string | undefined = "web";
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    const next = () => args[++i];
    if (arg === "--platform") platformRaw = next();
    else if (arg === "--device") out.device = next();
    else if (arg === "--url") out.url = next();
    else if (arg === "--session") out.session = next();
    else if (arg === "--changed-since") out.changedSince = next();
    else if (arg === "--context") out.context = next();
    else if (arg === "--max-steps") out.maxSteps = Number(next());
    else if (arg === "--timeout") out.timeoutMs = Number(next());
    else if (arg === "--output-dir") out.outputDir = next();
    else if (arg === "--output") out.output = next();
    else if (arg === "--config") out.configPath = next();
    else if (arg === "--json") out.json = true;
    else if (arg === "--headed") out.headed = true;
    else if (arg.startsWith("--")) return { error: `Unknown option ${arg}` };
    else if (!out.goal) out.goal = arg;
  }
  if (!out.goal) return { error: "Missing goal" };
  const goal = out.goal;
  if (platformRaw !== "web" && platformRaw !== "ios" && platformRaw !== "android") {
    return { error: `--platform must be web, ios or android (got ${String(platformRaw)})` };
  }
  out.platform = platformRaw;
  for (const [flag, v] of [
    ["--max-steps", out.maxSteps],
    ["--timeout", out.timeoutMs],
  ] as const) {
    if (v !== undefined && !(Number.isFinite(v) && v > 0)) {
      return { error: `${flag} needs a positive number` };
    }
  }
  if (out.session && out.platform !== "web") {
    return {
      error:
        "--session restores a web storage state and works only with --platform web. On iOS/Android, sign in as the first part of the goal instead.",
    };
  }
  return { ...out, goal };
}

function collectChanges(baseRef: string, cwd: string): Promise<ExploreChanges> {
  return import("../core/filters.js").then(({ collectGitChanges }) => {
    const changes = collectGitChanges(baseRef, cwd);
    let description: string | undefined;
    try {
      description =
        execFileSync("git", ["log", "--format=%s%n%b", `${changes.mergeBase ?? baseRef}..HEAD`], {
          cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        })
          .trim()
          .slice(0, 4000) || undefined;
    } catch {
      description = undefined;
    }
    return { baseRef, files: changes.files, diff: changes.diff, description };
  });
}

function printSummary(result: ExploreRunResult, reportPath: string): void {
  const log = (s: string) => process.stderr.write(`${s}\n`);
  log("");
  log(
    `ended: ${result.endReason} after ${result.steps} step(s), ${(result.durationMs / 1000).toFixed(1)} s`,
  );
  if (result.error) log(`error: ${result.error}`);
  log(`assessment: ${result.assessment}`);
  const issues = result.findings.filter((f) => f.severity === "issue").length;
  log(`findings: ${issues} issue(s), ${result.findings.length - issues} warning(s)`);
  const cost = result.usage.cost !== undefined ? `, cost $${result.usage.cost.toFixed(4)}` : "";
  log(`tokens: ${result.usage.totalTokens}${cost}`);
  log(`report: ${reportPath}`);
}

/** `spana explore`: returns the process exit code. */
export async function runExploreCommand(args: string[]): Promise<number> {
  const parsed = parseExploreArgs(args);
  if ("error" in parsed) {
    console.error(`${parsed.error}\n\n${USAGE}`);
    return 1;
  }
  const opts = parsed;
  const log = (s: string) => process.stderr.write(`${s}\n`);

  const { loadConfig } = await import("./config-loader.js");
  const { config, configPath } = await loadConfig({
    configPath: opts.configPath,
    allowMissing: true,
  });
  const configDir = configPath ? dirname(configPath) : process.cwd();
  const resolveFromConfig = (p: string) => resolve(configDir, p);

  let changes: ExploreChanges | undefined;
  if (opts.changedSince) {
    try {
      changes = await collectChanges(opts.changedSince, process.cwd());
    } catch (err) {
      console.error(
        `--changed-since ${opts.changedSince} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 1;
    }
  }

  const outputDir = resolve(
    opts.outputDir ?? join(".spana", "explore", new Date().toISOString().replaceAll(/[:.]/g, "-")),
  );

  const { runExploreLoop, formatExploreReport, isNonAppChange } = await import("../api/explore.js");

  // Skip before booting a browser or device when there is nothing to explore.
  if (changes && (changes.files.length === 0 || isNonAppChange(changes.files))) {
    log(`skipped: no app changes since ${opts.changedSince}`);
    return 0;
  }

  // Runtime builders print with console.log; keep stdout for the JSON result or the flow draft.
  console.log = console.error;

  const { createPromiseApp } = await import("../api/app.js");
  const { Effect } = await import("effect");
  const runtimeMod = await import("../runtime/local.js");

  let built: Awaited<ReturnType<typeof runtimeMod.buildWebRuntime>> | null;
  try {
    if (opts.platform === "web") {
      built = await runtimeMod.buildWebRuntime({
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
    } else {
      let device = null;
      if (opts.device) {
        const { findDeviceById } = await import("../device/discover.js");
        device = findDeviceById(opts.device);
        if (!device) {
          console.error(`Device ${opts.device} not found. Run \`spana devices\` to list targets.`);
          return 1;
        }
        if (device.platform !== opts.platform) {
          console.error(`Device ${opts.device} is ${device.platform}, not ${opts.platform}.`);
          return 1;
        }
      }
      built =
        opts.platform === "ios"
          ? await runtimeMod.buildLocalIOSRuntime(config, device, resolveFromConfig)
          : await runtimeMod.buildLocalAndroidRuntime(config, device, resolveFromConfig);
      if (!built) {
        console.error(
          `No ${opts.platform} target: boot a ${opts.platform === "ios" ? "simulator" : "emulator"} or connect a device, and set apps.${opts.platform} in spana.config.ts. Check with \`spana doctor --platform ${opts.platform}\`.`,
        );
        return 1;
      }
    }
  } catch (err) {
    console.error(
      `explore failed to start ${opts.platform}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }

  const { runtime, engineConfig } = built;
  try {
    const app = createPromiseApp(
      runtime.driver,
      engineConfig.appId,
      engineConfig.coordinatorConfig,
      undefined,
      { platform: opts.platform },
    );

    if (opts.platform === "web") {
      const cfgUrl = config.apps?.web?.url;
      const url =
        opts.url ??
        (typeof cfgUrl === "function" ? cfgUrl({ workerIndex: 0, parallelIndex: 0 }) : cfgUrl);
      if (url) await app.openLink(url);
    } else {
      await app.launch();
    }

    const { captureCompactScreenSummary } = await import("../api/agent-fixture.js");
    const { summarizeElementTree } = await import("../api/explore.js");
    const driver = runtime.driver;
    const parse = engineConfig.coordinatorConfig.parse;
    // Native screens and system sheets live outside the webview DOM, so the model also gets the native tree.
    const describeScreen =
      opts.platform === "web"
        ? undefined
        : async () => {
            const dom = await captureCompactScreenSummary(app);
            const native = await runEffectPromise(Effect.orDie(driver.dumpHierarchy))
              .then((raw) => summarizeElementTree(parse(raw)))
              .catch(() => "");
            return native ? `${dom}\nNATIVE:\n${native}` : dom;
          };

    log(`exploring (${opts.platform}): ${opts.goal}`);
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
      onEvent: (e) => {
        if (e.type === "step") {
          log(
            `step ${e.step}: ${e.actions} action(s), ${((e.durationMs ?? 0) / 1000).toFixed(1)} s`,
          );
        } else if (e.type === "finding" && e.finding) {
          log(
            `  ${e.finding.severity === "issue" ? "ISSUE" : "warning"}: ${e.finding.title}${e.finding.url ? ` (${e.finding.url})` : ""}`,
          );
        } else if (e.type === "action-error") {
          log(`  action failed: ${e.message}`);
        }
      },
    });

    mkdirSync(outputDir, { recursive: true });
    const reportPath = join(outputDir, "report.md");
    writeFileSync(reportPath, formatExploreReport(result), "utf8");
    writeFileSync(join(outputDir, "report.json"), JSON.stringify(result, null, 2), "utf8");
    if (opts.output) {
      const absOut = resolve(opts.output);
      mkdirSync(dirname(absOut), { recursive: true });
      writeFileSync(absOut, result.flowCode, "utf8");
      log(`flow draft (${result.actions.length} actions): ${absOut}`);
    }
    printSummary(result, reportPath);
    if (opts.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else if (!opts.output) process.stdout.write(result.flowCode); // keeps `spana explore "x" > flow.ts` working

    const hasIssue = result.findings.some((f) => f.severity === "issue");
    return hasIssue || result.endReason === "error" ? 1 : 0;
  } catch (err) {
    console.error(`explore failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    await runtime.cleanup();
  }
}
