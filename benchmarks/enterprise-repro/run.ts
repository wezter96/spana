#!/usr/bin/env bun
/**
 * Runs the existing benchmark harnesses and records the machine and commit they ran on.
 *
 *   bun benchmarks/enterprise-repro/run.ts --suite=visual-gpu|scale|cross-platform|all [--dry-run]
 *
 * `--dry-run` prints the plan as JSON and starts nothing. Environment variables such as
 * BENCH_ROUNDS and BENCH_WORKERS reach the harnesses unchanged.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { bloodBrowserVersion } from "../playwright-scale/blood-version.js";
import { captureProvenance, repoRoot } from "./provenance.js";
import {
  checkCrossPlatformRun,
  checkScaleRun,
  checkVisualGpu,
  outDir,
  readJson,
  type Check,
} from "./verify.js";

const at = (path: string) => resolve(repoRoot, path);

interface Suite {
  suite: string;
  cwd: string;
  command: string[];
  /** The JSON file the harness writes. */
  output: string;
  check: Check;
  needs: { path: string; setup: string }[];
}

const spanaCli = {
  path: at("packages/spana/dist/cli.js"),
  setup: "bun run --cwd packages/spana build",
};
const scaleDir = at("benchmarks/playwright-scale");
const crossPlatformDir = at("benchmarks/cross-platform-suite");
const visualGpuOut = join(outDir, "visual-gpu.json");
const crossPlatformOut = join(outDir, "cross-platform.json");

const SUITES: Suite[] = [
  {
    suite: "visual-gpu",
    cwd: repoRoot,
    command: ["bun", "benchmarks/visual-gpu/bench.ts", "--out", relative(repoRoot, visualGpuOut)],
    output: visualGpuOut,
    check: checkVisualGpu,
    needs: [],
  },
  {
    suite: "scale",
    cwd: scaleDir,
    command: ["bun", "run.ts"],
    output: join(scaleDir, "results.json"),
    check: checkScaleRun,
    needs: [
      spanaCli,
      {
        path: join(scaleDir, "node_modules/@playwright/test/cli.js"),
        setup: "(cd benchmarks/playwright-scale && npm install --ignore-scripts --no-package-lock)",
      },
    ],
  },
  {
    suite: "cross-platform",
    cwd: crossPlatformDir,
    // "all" is web and Electron; the README has the commands for Android and iOS.
    command: ["node", "run.mjs", "--platform", "all"].concat(
      "--out",
      relative(crossPlatformDir, crossPlatformOut),
    ),
    output: crossPlatformOut,
    check: checkCrossPlatformRun,
    needs: [
      spanaCli,
      {
        path: join(crossPlatformDir, "node_modules/electron/package.json"),
        setup:
          "(cd benchmarks/cross-platform-suite && npm install && node node_modules/electron/install.js)",
      },
    ],
  },
];

const { values: flags } = parseArgs({
  options: { suite: { type: "string" }, "dry-run": { type: "boolean", default: false } },
});
const selected = SUITES.filter(({ suite }) => flags.suite === "all" || flags.suite === suite);
if (selected.length === 0) {
  console.error("Usage: run.ts --suite=visual-gpu|scale|cross-platform|all [--dry-run]");
  process.exit(2);
}

function execute({ command, cwd, output, check, needs }: Suite) {
  const missing = needs.filter(({ path }) => !existsSync(path)).map(({ setup }) => setup);
  if (flags["dry-run"]) return { status: "planned", missing };
  if (missing.length > 0) {
    return { status: "failed", problems: missing.map((setup) => `run first: ${setup}`) };
  }
  const [cmd = "", ...args] = command;
  const startedAt = Date.now();
  const { status: exitCode } = spawnSync(cmd, args, { cwd, stdio: "inherit" });
  const wallMs = Date.now() - startedAt;
  // A harness that died must not be judged by the file an earlier run left behind.
  const fresh = existsSync(output) && statSync(output).mtimeMs >= startedAt;
  const problems = fresh ? check(readJson(output)) : ["no output was written"];
  if (exitCode !== 0) problems.push(`exit code ${String(exitCode)}`);
  return { status: problems.length === 0 ? "passed" : "failed", wallMs, problems };
}

const provenance = { ...captureProvenance(), bloodBrowser: bloodBrowserVersion() };
if (!flags["dry-run"]) mkdirSync(outDir, { recursive: true });
const suites = [];
for (const suite of selected) {
  suites.push({
    suite: suite.suite,
    cwd: relative(repoRoot, suite.cwd) || ".",
    command: suite.command,
    output: relative(repoRoot, suite.output),
    ...execute(suite),
  });
}
const record = { schemaVersion: 1, dryRun: flags["dry-run"], provenance, suites };
const json = `${JSON.stringify(record, null, 2)}\n`;
if (flags["dry-run"]) {
  process.stdout.write(json);
} else {
  writeFileSync(join(outDir, "run.json"), json);
  for (const { suite, status } of suites) console.log(`${status}  ${suite}`);
  if (suites.some(({ status }) => status !== "passed")) process.exitCode = 1;
}
