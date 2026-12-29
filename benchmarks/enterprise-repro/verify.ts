#!/usr/bin/env bun
/**
 * Checks recorded benchmark JSON: provenance, schema and arithmetic. It does not run a benchmark.
 *
 *   bun benchmarks/enterprise-repro/verify.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { isRecord } from "../../packages/spana/src/core/type-guards.js";
import { median, repoRoot } from "./provenance.js";

/** Problems found in one file; an empty list means it is consistent. */
export type Check = (data: unknown) => string[];

export const outDir = join(import.meta.dir, ".out");
export const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

const rec = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const positive = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

function checkProvenance(value: unknown): string[] {
  const p = rec(value);
  const problems = ["cpu", "os", "arch", "bun", "node", "spana"]
    .filter((key) => !text(p[key]) || p[key] === "unknown")
    .map((key) => `provenance.${key} is missing`);
  if (Number.isNaN(Date.parse(text(p["capturedAt"])))) problems.push("provenance.capturedAt");
  if (!/^[0-9a-f]{40}$/.test(text(p["gitSha"]))) problems.push("provenance.gitSha is not a commit");
  if (typeof p["gitDirty"] !== "boolean") problems.push("provenance.gitDirty is missing");
  for (const key of ["cores", "ramBytes"]) {
    if (!positive(p[key])) problems.push(`provenance.${key} is not a positive number`);
  }
  return problems;
}

/** `tolerance` covers a median that was rounded when it was recorded. */
function checkSeries(label: string, runs: unknown, recorded: unknown, tolerance: number): string[] {
  const samples = list(runs).filter(positive);
  if (samples.length === 0 || samples.length !== list(runs).length) {
    return [`${label}: runs must be positive numbers`];
  }
  const actual = median(samples);
  return positive(recorded) && Math.abs(actual - recorded) <= tolerance
    ? []
    : [`${label}: recorded median ${String(recorded)}, runs give ${actual}`];
}

const allPassed = (passed: unknown): boolean => {
  const match = /^(\d+)\/(\d+)/.exec(text(passed));
  return match !== null && match[1] === match[2] && Number(match[1]) > 0;
};

/** The curated `cross-platform-suite/results.json`. */
export const checkCrossPlatform: Check = (data) => {
  const root = rec(data);
  const problems: string[] = [];
  const hosts = Object.entries(rec(root["hosts"]));
  if (hosts.length === 0) problems.push("hosts is empty");
  for (const [name, host] of hosts) {
    for (const key of ["os", "cpu", "bun", "node"]) {
      if (!text(rec(host)[key])) problems.push(`hosts.${name}.${key} is missing`);
    }
    if (!positive(rec(host)["cores"])) problems.push(`hosts.${name}.cores is missing`);
  }

  let series = 0;
  const visit = (value: unknown, path: string) => {
    if (Array.isArray(value)) {
      value.forEach((item, i) => visit(item, `${path}[${i}]`));
    } else if (isRecord(value)) {
      if ("runsMs" in value) {
        series++;
        const label = text(value["runner"]) || path;
        problems.push(...checkSeries(label, value["runsMs"], value["medianMs"], 0.5));
        if (!allPassed(value["passed"])) problems.push(`${label}: not every flow passed`);
      }
      for (const [key, child] of Object.entries(value)) visit(child, path ? `${path}.${key}` : key);
    }
  };
  visit(root, "");
  if (series === 0) problems.push("no measured series");

  // The notes quote a ratio against the WebdriverIO median of the same table.
  const android = list(rec(rec(root["android6ComposeFlows"])["darwinArm64"])["rows"]).map(rec);
  const wdio = android.find((row) => text(row["runner"]).startsWith("WebdriverIO"))?.["medianMs"];
  if (!positive(wdio)) problems.push("android6ComposeFlows: no WebdriverIO baseline");
  for (const row of android) {
    const claimed = /([\d.]+)x faster than WDIO/.exec(text(row["note"]))?.[1];
    if (!claimed || !positive(wdio)) continue;
    const actual = (wdio / Number(row["medianMs"])).toFixed(2);
    if (actual !== claimed) {
      problems.push(`${text(row["runner"])}: note says ${claimed}x, medians give ${actual}x`);
    }
  }
  return problems;
};

export const checkVisualGpu: Check = (data) => {
  const root = rec(data);
  const problems = checkProvenance(root["provenance"]);
  if (root["schemaVersion"] !== 1) problems.push("schemaVersion is not 1");
  const { width, height, rounds } = rec(root["workload"]);
  const pixels = positive(width) && positive(height) ? width * height : 0;
  const batches = list(root["batches"]).map(rec);
  const kernel = list(root["metalKernel"]).map(rec);

  const seen = new Set<string>();
  for (const row of batches) {
    const label = `${text(row["id"])} ${String(row["changedRatio"])}`;
    seen.add(label);
    problems.push(...checkSeries(label, row["runsMs"], row["medianMs"], 0.001));
    const runs = list(row["runsMs"]).filter(positive);
    if (runs.length !== rounds) problems.push(`${label}: expected ${String(rounds)} runs`);
    if (row["minMs"] !== Math.min(...runs) || row["maxMs"] !== Math.max(...runs)) {
      problems.push(`${label}: min or max does not match the runs`);
    }
    if (row["changedPixelsPerFrame"] !== Math.floor(pixels * Number(row["changedRatio"]))) {
      problems.push(`${label}: changed pixels do not match the ratio`);
    }
    if (!text(row["backend"])) problems.push(`${label}: no backend`);
  }
  for (const row of [...batches, ...kernel]) {
    const perFrame = Number(row["medianMs"]) / Number(row["frames"]);
    if (!(Math.abs(perFrame - Number(row["perFrameMs"])) <= 0.001)) {
      problems.push(`${text(row["id"]) || "metal-kernel"}: perFrameMs is not median / frames`);
    }
  }
  const skipped = new Set(list(root["skipped"]).map((row) => text(rec(row)["id"])));
  for (const id of ["rust-mt-simd", "rust-single-frame", "metal-sync", "hybrid-async"]) {
    if (skipped.has(id)) continue;
    for (const ratio of [0.01, 0.5]) {
      if (!seen.has(`${id} ${ratio}`)) problems.push(`${id} ${ratio}: row is missing`);
    }
  }
  if (kernel.length === 0 && !skipped.has("metal-kernel")) problems.push("metalKernel is empty");
  return problems;
};

/** Fresh output of `cross-platform-suite/run.mjs`, which exits 0 even when a runner failed. */
export const checkCrossPlatformRun: Check = (data) => {
  const suites = Object.values(rec(rec(data)["suites"]))
    .flatMap(list)
    .map(rec);
  const problems = suites.length === 0 ? ["no suites were run"] : [];
  for (const row of suites) {
    const label = text(row["label"]);
    if (row["ok"] !== true) problems.push(`${label}: failed`);
    else problems.push(...checkSeries(label, row["runs"], row["medianMs"], 0.5));
  }
  return problems;
};

/** Fresh output of `playwright-scale/run.ts`, which exits 0 even when flows failed. */
export const checkScaleRun: Check = (data) => {
  const variants = list(rec(data)["variants"]).map(rec);
  const problems = variants.length === 0 ? ["no variants were run"] : [];
  for (const row of variants) {
    if (!allPassed(row["cleanRuns"])) {
      problems.push(`${text(row["id"])}: ${text(row["cleanRuns"])} clean runs`);
    }
  }
  return problems;
};

/** What `run.ts` writes, and what it prints with `--dry-run`. */
export const checkRunRecord: Check = (data) => {
  const root = rec(data);
  const problems = checkProvenance(root["provenance"]);
  if (root["schemaVersion"] !== 1) problems.push("schemaVersion is not 1");
  const suites = list(root["suites"]).map(rec);
  if (suites.length === 0) problems.push("suites is empty");
  for (const suite of suites) {
    const label = text(suite["suite"]) || "suite";
    if (list(suite["command"]).length === 0) problems.push(`${label}: no command`);
    if (!text(suite["output"])) problems.push(`${label}: no output path`);
    const expected = root["dryRun"] === true ? "planned" : "passed";
    if (suite["status"] !== expected) {
      const reasons = list(suite["problems"]).map(text).join("; ");
      problems.push(`${label}: ${text(suite["status"])}${reasons ? ` (${reasons})` : ""}`);
    }
  }
  return problems;
};

if (import.meta.main) {
  const files: [path: string, check: Check, optional?: boolean][] = [
    [resolve(repoRoot, "benchmarks/cross-platform-suite/results.json"), checkCrossPlatform],
    [resolve(repoRoot, "benchmarks/visual-gpu/results.json"), checkVisualGpu],
    [join(outDir, "run.json"), checkRunRecord, true],
  ];
  for (const [path, check, optional] of files) {
    const name = relative(repoRoot, path);
    if (optional && !existsSync(path)) {
      console.log(`-     ${name} (not generated)`);
      continue;
    }
    const problems = check(readJson(path));
    console.log(`${problems.length === 0 ? "ok   " : "FAIL "} ${name}`);
    for (const problem of problems) console.log(`      ${problem}`);
    if (problems.length > 0) process.exitCode = 1;
  }
}
