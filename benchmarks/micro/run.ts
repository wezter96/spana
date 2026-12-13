#!/usr/bin/env bun
// Micro-benchmark: the same flows through the real CLI of several spana versions.
//
//   bun benchmarks/micro/run.ts [name=dir ...]
//
// Each `dir` holds `node_modules/spana-test` (e.g. `npm i spana-test@0.15.0 axe-core
// playwright-core` in a scratch dir). Without arguments it runs this checkout's build
// (`packages/spana/dist`, run `bun run build` there first) as "main".
// Env: MICRO_REPEATS (default 5), MICRO_ENGINES (default "cdp,playwright"),
// MICRO_SCENARIOS (default all), MICRO_EXTRA_WEB (JSON merged into execution.web),
// MICRO_VERBOSE=1 (print the CLI output of every run), MICRO_RUNTIME (bun or node).
//
// Prints, per version × engine × scenario, the median CLI wall time and the median flow time
// the CLI reported (summed over the flows when a scenario has several).
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startMicroServer } from "./server.js";

const here = import.meta.dir;
const repo = resolve(here, "../..");
const REPEATS = Number(process.env["MICRO_REPEATS"] ?? 5);
const ENGINES = (process.env["MICRO_ENGINES"] ?? "cdp,playwright").split(",");
// The runtime the CLI runs under: "bun" (default) or "node".
const RUNTIME = process.env["MICRO_RUNTIME"] ?? "bun";
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const parsedExtraWeb: unknown = JSON.parse(process.env["MICRO_EXTRA_WEB"] ?? "{}");
const EXTRA_WEB: Record<string, unknown> = isRecord(parsedExtraWeb) ? parsedExtraWeb : {};

type Scenario = { name: string; flows: string; args?: string[]; web?: Record<string, unknown> };
const SCENARIOS: Scenario[] = [
  { name: "cold", flows: "cold" },
  { name: "nav", flows: "nav" },
  { name: "click", flows: "click" },
  { name: "axe", flows: "axe" },
  { name: "busy", flows: "busy" },
  { name: "par4x16", flows: "par", args: ["--parallel", "--workers", "4"] },
  // The 0.22 report's profile: a fresh context per flow, many short flows, taps and checks.
  { name: "fresh16", flows: "par", web: { freshContextPerFlow: true } },
  // An editor page with a cross-site iframe: framed fills/taps/checks and main-page checks.
  { name: "frames", flows: "frames", web: { freshContextPerFlow: true } },
  // The same editor with a sibling-origin (same-site, in-process) iframe.
  { name: "sibling", flows: "sibling", web: { freshContextPerFlow: true } },
  // Role + name and text lookups on a large styled page.
  { name: "roles", flows: "roles" },
  { name: "lag", flows: "lag", web: { freshContextPerFlow: true } },
  { name: "evals", flows: "evals" },
  { name: "origins16", flows: "origins", web: { freshContextPerFlow: true } },
  { name: "helpers", flows: "helpers", web: { freshContextPerFlow: true } },
  {
    name: "helpers4w",
    flows: "helperspar",
    args: ["--parallel", "--workers", "4"],
    web: { freshContextPerFlow: true },
  },
].filter(
  (s) =>
    !process.env["MICRO_SCENARIOS"] || process.env["MICRO_SCENARIOS"].split(",").includes(s.name),
);

function mainDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "spana-micro-main-"));
  mkdirSync(join(dir, "node_modules"));
  symlinkSync(join(repo, "packages/spana"), join(dir, "node_modules/spana-test"));
  for (const dep of ["axe-core", "playwright-core"]) {
    symlinkSync(join(repo, "packages/spana/node_modules", dep), join(dir, "node_modules", dep));
  }
  return dir;
}

const versions: Array<[string, string]> =
  process.argv.length > 2
    ? process.argv.slice(2).map((a) => {
        const [name, dir] = a.split("=");
        if (!name || !dir) throw new Error(`Expected name=dir argument, got: ${a}`);
        return [name, resolve(dir)];
      })
    : [["main", mainDir()]];

const median = (xs: number[]) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;

function runCli(cwd: string, args: string[], env: Record<string, string>) {
  return new Promise<{ status: number | null; out: string; ms: number }>((done) => {
    const started = performance.now();
    const child = spawn(RUNTIME, [join(cwd, "node_modules/spana-test/dist/cli.js"), ...args], {
      cwd,
      env: { ...process.env, CI: "", NODE_ENV: "", ...env },
    });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("close", (status) => done({ status, out, ms: performance.now() - started }));
  });
}

const server = await startMicroServer();
console.log(
  `${"version".padEnd(10)} ${"engine".padEnd(11)} ${"scenario".padEnd(9)} ${"wall ms".padStart(8)} ${"flow ms".padStart(8)}   runs (wall)`,
);
for (const [name, dir] of versions) {
  for (const engine of ENGINES) {
    for (const s of SCENARIOS) {
      const work = join(dir, `micro-${s.name}`);
      rmSync(work, { recursive: true, force: true });
      cpSync(join(here, "flows", s.flows), join(work, "flows"), { recursive: true });
      const config = {
        apps: { web: { url: `${server.url}/` } },
        flowDir: "./flows",
        platforms: ["web"],
        artifacts: { outputDir: "./out", captureOnFailure: false },
        defaults: { waitTimeout: 5000 },
        execution: { web: { engine, headless: true, warmBrowser: false, ...s.web, ...EXTRA_WEB } },
      };
      writeFileSync(join(work, "spana.config.mjs"), `export default ${JSON.stringify(config)};`);
      // Node loads the .ts flows as ES modules only under "type": "module".
      writeFileSync(join(work, "package.json"), '{"type":"module"}');
      const walls: number[] = [];
      const flows: number[] = [];
      for (let i = 0; i < REPEATS; i++) {
        const r = await runCli(
          dir,
          ["test", "--config", join(work, "spana.config.mjs"), ...(s.args ?? [])],
          { MICRO_URL: server.url },
        );
        if (r.status !== 0) {
          console.error(
            `${name} ${engine} ${s.name} failed (exit ${r.status}):\n${r.out.slice(-2500)}`,
          );
          process.exit(1);
        }
        walls.push(r.ms);
        if (process.env["MICRO_VERBOSE"]) console.log(r.out);
        const flowMs = [...r.out.matchAll(/✓.*\((\d+)ms\)/g)].map((m) => Number(m[1]));
        // One flow: its time. Several (parallel): the sum, as a suite's summed test time.
        if (flowMs.length > 0) flows.push(flowMs.reduce((x, y) => x + y, 0));
      }
      console.log(
        `${name.padEnd(10)} ${engine.padEnd(11)} ${s.name.padEnd(9)} ${median(walls).toFixed(0).padStart(8)} ${(flows.length ? median(flows).toFixed(0) : "-").padStart(8)}   ${walls.map((x) => x.toFixed(0)).join(", ")}`,
      );
    }
  }
}
server.close();
