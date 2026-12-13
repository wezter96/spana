#!/usr/bin/env bun
// End-to-end speed check for 0.22: runs the 10 bench flows through the real CLI (built dist)
// with each variant and prints the median wall time of 3 runs.
//   bun benchmarks/v022/run.ts [variant ...]
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startBenchServer } from "./server.js";

const here = import.meta.dir;
const cli = resolve(here, "../../packages/spana/dist/cli.js");
const REPEATS = Number(process.env["BENCH_REPEATS"] ?? 3);
const CASSETTES = mkdtempSync(join(tmpdir(), "spana-bench22-cassettes-"));

type Variant = {
  name: string;
  flows?: string;
  web?: Record<string, unknown>;
  defaults?: Record<string, unknown>;
  args?: string[];
  env?: Record<string, string>;
};
const VARIANTS: Variant[] = [
  { name: "baseline", web: { warmBrowser: false } },
  { name: "warm", web: { warmBrowser: true } },
  // No engine / isolation set: what a user who only upgrades gets.
  { name: "default-config", raw: { warmBrowser: false } },
  { name: "default-playwright", raw: { warmBrowser: false, engine: "playwright" } },
  // Warm on (the new local default) and one flow per run: run 2 must not inherit run 1's state.
  { name: "warm-carryover", flows: "flows-one", raw: { warmBrowser: true } },
  { name: "snapshot", flows: "flows-snapshot", web: { warmBrowser: false } },
  // Records the cassettes the replay variants read (run it first).
  {
    name: "cassette-record",
    web: {
      warmBrowser: false,
      networkCassette: { mode: "record", match: "**/api/**", dir: CASSETTES },
    },
  },
  {
    name: "cassette-replay",
    web: {
      warmBrowser: false,
      networkCassette: { mode: "replay", match: "**/api/**", dir: CASSETTES },
    },
  },
  // 40 flows, 8 workers: how many contexts (tabs) share one Chromium.
  ...[1, 4, 8].map((n) => ({
    name: `par8-ctx${n}`,
    flows: "flows-many",
    args: ["--parallel", "--workers", "8"],
    web: { warmBrowser: false, maxContextsPerBrowser: n },
  })),
  {
    name: "snapshot+replay",
    flows: "flows-snapshot",
    web: {
      warmBrowser: false,
      networkCassette: { mode: "auto", match: "**/api/**", dir: CASSETTES },
    },
  },
];

const server = await startBenchServer();
const pick = process.argv.slice(2);
const rows: string[] = [];
for (const v of VARIANTS.filter((x) => pick.length === 0 || pick.includes(x.name))) {
  const dir = mkdtempSync(join(tmpdir(), "spana-bench22-"));
  const config = {
    apps: { web: { url: server.url } },
    flowDir: resolve(here, v.flows ?? "flows"),
    artifacts: { outputDir: join(dir, "out") },
    platforms: ["web"],
    defaults: { waitTimeout: 5000, ...v.defaults },
    execution: { web: { engine: "cdp", headless: true, freshContextPerFlow: true, ...v.web } },
    ...(v.raw ? { execution: { web: { headless: true, ...v.raw } } } : {}),
  };
  const configPath = join(dir, "spana.config.mjs");
  writeFileSync(configPath, `export default ${JSON.stringify(config)};`);
  const times: number[] = [];
  for (let i = 0; i < REPEATS; i++) {
    const t = performance.now();
    // Async: the app server runs in this process and must keep answering during the run.
    const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
      (done) => {
        const child = spawn(
          "node",
          [cli, "test", "--config", configPath, "--quiet", ...(v.args ?? [])],
          {
            env: { ...process.env, CI: "", ...v.env },
          },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c) => (stdout += c));
        child.stderr.on("data", (c) => (stderr += c));
        child.on("close", (status) => done({ status, stdout, stderr }));
      },
    );
    const ms = performance.now() - t;
    if (r.status !== 0) {
      console.error(
        `${v.name} failed (exit ${r.status}):\n${r.stdout.slice(-3000)}\n${r.stderr.slice(-3000)}`,
      );
      process.exit(1);
    }
    times.push(ms);
  }
  const sortedTimes = times.toSorted((a, b) => a - b);
  rows.push(
    `${v.name.padEnd(22)} ${(sortedTimes[Math.floor(sortedTimes.length / 2)] ?? 0).toFixed(0).padStart(6)} ms   (runs: ${sortedTimes.map((x) => x.toFixed(0)).join(", ")})`,
  );
  console.log(rows.at(-1));
}
server.close();
