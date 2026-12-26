#!/usr/bin/env bun
/**
 * bun scripts/bench-ab.ts [--base origin/main] [--seed 42] [--reported-ms] -- bun ./suite.ts
 * Each child runs at its checkout root. For a new fixture pass its absolute path
 * and load Spana from process.cwd(). By default we measure process wall time.
 * With --reported-ms print a positive duration in milliseconds on the last line.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

type Side = "base" | "current";
type Pair = Record<Side, number>;
const minPairs = 6;
const maxPairs = 20;

function randomSource(seed: number) {
  let state = seed;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export function pairOrders(seed: number): Side[][] {
  const random = randomSource(seed);
  return Array.from({ length: maxPairs + 1 }, (): Side[] =>
    random() < 0.5 ? ["current", "base"] : ["base", "current"],
  );
}

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return ((values[mid] ?? 0) + (values[Math.floor((values.length - 1) / 2)] ?? 0)) / 2;
}

function interval(samples: number[], observed: number[]) {
  samples.sort((a, b) => a - b);
  observed.sort((a, b) => a - b);
  // Split 5% across both tails, both measures and all planned looks.
  const risk = 0.025 / (2 * (maxPairs - minPairs + 1));
  const tail = Math.floor(samples.length * risk);

  // A percentile bootstrap can be too narrow for small samples. Enclose the
  // exact median interval as well. Rank k is usable only when P(X < k) <= risk
  // for X ~ Binomial(n, 1/2). Without a usable rank, keep sampling.
  const n = observed.length;
  let mass = 0.5 ** n;
  let cumulative = mass;
  let rank = 0;
  while (cumulative <= risk) {
    rank++;
    mass *= (n - rank + 1) / rank;
    cumulative += mass;
  }
  return {
    low: Math.min(samples[tail] ?? -Infinity, observed[rank - 1] ?? -Infinity),
    high: Math.max(samples[samples.length - tail - 1] ?? Infinity, observed[n - rank] ?? Infinity),
  };
}

export function bootstrap(pairs: readonly Pair[], seed: number) {
  if (pairs.length < minPairs || pairs.length > maxPairs) throw new Error("Expected 6–20 pairs");
  const random = randomSource(seed);
  const gains = [];
  const percentages = [];
  // Resample whole pairs so a slow round affects both sides together.
  for (let i = 0; i < 20000; i++) {
    const deltas = [];
    const relative = [];
    for (let j = 0; j < pairs.length; j++) {
      const pair = pairs[Math.floor(random() * pairs.length)];
      if (!pair) throw new Error("Missing sample");
      const saved = pair.base - pair.current;
      deltas.push(saved);
      relative.push((100 * saved) / pair.base);
    }
    gains.push(median(deltas));
    percentages.push(median(relative));
  }
  const ms = interval(
    gains,
    pairs.map(({ base, current }) => base - current),
  );
  const percent = interval(
    percentages,
    pairs.map(({ base, current }) => (100 * (base - current)) / base),
  );
  let verdict = "inconclusive";
  if (ms.low > 10 && percent.low > 5) verdict = "faster";
  if (ms.high < -10 && percent.high < -5) verdict = "slower";
  return {
    baseMedianMs: median(pairs.map((p) => p.base)),
    currentMedianMs: median(pairs.map((p) => p.current)),
    savedMsCI: ms,
    savedPercentCI: percent,
    verdict,
  };
}

function measure(cwd: string, command: string[], reported: boolean) {
  const [program, ...args] = command;
  if (!program) throw new Error("Missing benchmark command");
  const start = performance.now();
  const output = execFileSync(program, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", reported ? "pipe" : "inherit", "inherit"],
  });
  if (!reported) return performance.now() - start;
  const duration = Number(output.trim().split("\n").at(-1));
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("Invalid benchmark time");
  return duration;
}

function run() {
  const args = process.argv.slice(2);
  // Bun strips a leading separator when the harness has no options.
  if (args[0] && !args[0].startsWith("-")) args.unshift("--");
  const separator = args.indexOf("--");
  if (separator < 0 || separator === args.length - 1)
    throw new Error("Pass -- followed by the suite command");
  const command = args.slice(separator + 1);
  const { values } = parseArgs({
    args: args.slice(0, separator),
    options: {
      base: { type: "string", default: "origin/main" },
      seed: { type: "string", default: "42" },
      "reported-ms": { type: "boolean", default: false },
    },
  });
  const seed = Number(values.seed);
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff)
    throw new Error("Expected a uint32 seed");
  const sha = execFileSync("git", ["merge-base", "HEAD", values.base], { encoding: "utf8" }).trim();
  console.log({ mergeBase: sha, seed, command });
  const temp = mkdtempSync(join(tmpdir(), "spana-ab-"));
  const paths = { base: join(temp, "base"), current: process.cwd() };
  try {
    execFileSync("git", ["worktree", "add", "--detach", paths.base, sha], { stdio: "inherit" });
    try {
      execFileSync("bun", ["install", "--frozen-lockfile"], { cwd: paths.base, stdio: "inherit" });
      for (const cwd of Object.values(paths)) {
        execFileSync("bun", ["run", "--cwd", "packages/spana", "build"], { cwd, stdio: "inherit" });
      }
      const pairs: Pair[] = [];
      for (const [round, order] of pairOrders(seed).entries()) {
        const pair = { base: 0, current: 0 };
        for (const side of order) pair[side] = measure(paths[side], command, values["reported-ms"]);
        console.log({ round, order, ...pair });
        if (round === 0) continue;
        pairs.push(pair);
        if (pairs.length < minPairs) continue;
        const result = bootstrap(pairs, seed ^ 0x9e3779b9);
        console.log({ pairs: pairs.length, ...result });
        if (result.verdict !== "inconclusive") break;
      }
    } finally {
      execFileSync("git", ["worktree", "remove", "--force", paths.base], { stdio: "inherit" });
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) run();
